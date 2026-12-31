import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type ErrorRequestHandler } from "express";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { validationErrorMiddleware } from "../../auth/middlewares/validationError.middleware";
import supplierOrderRoutes from "../routes/commande-fournisseur.routes";
import { claimMaterialRfqDispatch } from "./material-rfq-delivery.repository";
import { readMaterialRfq } from "./material-rfq.repository";
import { saveMaterialPurchaseNeedsTx } from "./material-purchasing.repository";

const configuration = new URL(process.env.DATABASE_URL || "postgres://127.0.0.1/off");
const isolated = process.env.CERP_MATERIAL_PURCHASING_POSTGRES_TEST === "1" &&
  process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  configuration.hostname === "127.0.0.1" &&
  configuration.port === (process.env.CERP_E2E_DB_PORT ?? "55432") && configuration.pathname === "/cerp_test";
const base = "/commandes-fournisseurs/material-purchasing";
type CapturedMail = { to: string[]; subject: string; text: string; attachments: { filename: string; content: string }[] };

describe.skipIf(!isolated)("Achats matière sur PostgreSQL jetable", () => {
  afterAll(() => pool.end());

  it("résout la même adresse en aperçu et avant remise sans envoyer de message", async () => {
    const actor = (await pool.query("SELECT id FROM public.users WHERE status='Active' ORDER BY id LIMIT 1")).rows[0].id;
    const audit = { user_id:actor, ip:null, user_agent:null, device_type:null, os:null, browser:null, path:null,
      page_key:null, client_session_id:null };
    const rfq = (await pool.query(`INSERT INTO public.material_rfqs(title,currency,created_by)
      VALUES('Recette contacts locaux','EUR',$1) RETURNING id`, [actor])).rows[0].id;
    const supplier = randomUUID();
    await pool.query(`INSERT INTO public.fournisseurs(id,code,nom,email,actif,status)
      VALUES($1,$2,'Fournisseur test','adresse-invalide',true,'actif')`, [supplier,`TEST-${supplier.slice(0,8)}`]);
    await pool.query(`INSERT INTO public.material_rfq_suppliers(rfq_id,supplier_id,supplier_name)
      VALUES($1,$2,'Fournisseur test')`, [rfq,supplier]);
    await pool.query(`INSERT INTO public.fournisseur_contacts(fournisseur_id,nom,email,actif,is_primary)
      VALUES ($1,'Secondaire','secondaire@example.invalid',true,false),($1,'Principal','principal@example.invalid',true,true)`, [supplier]);
    const preview = async () => (await readMaterialRfq(rfq)).suppliers[0];
    expect((await preview()).email).toBe("principal@example.invalid");
    await pool.query("UPDATE public.fournisseurs SET email='general@example.invalid' WHERE id=$1", [supplier]);
    expect((await preview()).email).toBe("general@example.invalid");
    await pool.query("UPDATE public.fournisseurs SET email=NULL WHERE id=$1", [supplier]);
    await pool.query("UPDATE public.fournisseur_contacts SET actif=false WHERE fournisseur_id=$1 AND is_primary", [supplier]);
    expect((await preview()).email).toBeNull();
    expect(await claimMaterialRfqDispatch(rfq,supplier,audit)).toBeNull();
    expect((await preview()).sendStatus).toBe("FAILED");
    await pool.query("UPDATE public.fournisseur_contacts SET actif=true WHERE fournisseur_id=$1 AND is_primary", [supplier]);
    const claimed = await claimMaterialRfqDispatch(rfq,supplier,audit);
    expect(claimed).toMatchObject({recipient:"principal@example.invalid",mode:"test"});
    await pool.query("UPDATE public.fournisseurs SET email='nouveau@example.invalid' WHERE id=$1", [supplier]);
    expect((await preview()).email).toBe("principal@example.invalid");
  });

  it("envoie un appel à plusieurs fournisseurs, attribue un palier puis conserve une offre tardive", async () => {
    const identity = await pool.query<{ database: string; port: number }>(
      'SELECT current_database() AS database,inet_server_port() AS port',
    );
    expect(identity.rows[0]).toEqual({ database: "cerp_test", port: Number(configuration.port) });

    const suffix = randomUUID().slice(0, 8);
    const suppliers = [randomUUID(), randomUUID(), randomUUID()];
    const { rows: [actor] } = await pool.query<{ id: number }>(
      "SELECT id::int FROM public.users WHERE status='Active' ORDER BY id LIMIT 1",
    );
    const { rows: [of] } = await pool.query<{ id: number; version: string }>(
      `INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,technical_preparation,quantite_lancee,created_by,updated_by)
       SELECT $1,'901',p.article_id,p.id,jsonb_build_object('selected_version_id',v.id),50,$2,$2
       FROM public.pieces_techniques p JOIN public.piece_technique_versions v ON v.piece_technique_id=p.id
       WHERE p.article_id IS NOT NULL AND v.id='23000000-0000-4000-8000-000000000001'
       RETURNING id::int,technical_preparation->>'selected_version_id' AS version`,
      [`RFQ-TEST-${suffix}`, actor.id],
    );
    const { rows: articles } = await pool.query<{ id: string }>(
      `INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,
        article_type,article_category,unite,stock_managed,lot_tracking,created_by,updated_by)
       SELECT id,id,'RFQ-'||id::text,'Barre RFQ synthétique','TEST-RFQ',1,1,'VALIDE','PURCHASED','matiere','mm',true,true,$2,$2
       FROM unnest($1::uuid[]) AS ids(id) RETURNING id::text`, [[randomUUID(), randomUUID()], actor.id],
    );
    for (const [index, id] of suppliers.entries()) {
      await pool.query(`INSERT INTO public.fournisseurs(id,code,nom,raison_sociale,email,actif,status)
        VALUES($1::uuid,$2,$3,$3,$4,true,'actif')`, [id,
        `RFQTEST-${suffix}-${index}`, `Fournisseur test ${index}`, index === 2 ? null : `rfq-${suffix}-${index}@example.local`]);
      if (index === 2) await pool.query(`INSERT INTO public.fournisseur_contacts(fournisseur_id,nom,email,actif,is_primary)
        VALUES ($1::uuid,'Contact commercial',$2,true,true)`, [id, `rfq-${suffix}-2@example.local`]);
    }
    const sourceRefs = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const needs = await withRealtimeOutboxTransaction(await pool.connect(), tx => saveMaterialPurchaseNeedsTx(tx,
      sourceRefs.map((sourceRef, index) => ({ needId: null, ofId: of.id, sourceRef,
        articleId: articles[index % 2].id, designation: `Barre synthétique ${index + 1}`, supplierId: null,
        ofQuantityAtSelection: 50, technicalVersion: of.version, selectionSource: "CUT_PLAN",
        sourceBarLengthMm: index < 2 ? 3020 : 3000, section: `Ø ${25 + index} mm`,
        currency: "EUR", destinationId: null, unit: "barre", stockUnit: "mm",
        coefficient: index < 2 ? 3020 : 3000, usablePerBar: 3000, quantity: index < 2 ? 2 : 1,
        assigned: index < 2 ? 5500 : 500, price: null, due: "2027-01-12", requirements: ["Certificat 3.1"], operation: "Découpe",
      })), { user_id: actor.id }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: actor.id, role: req.get("x-test-role") ?? "Responsable achats" } as typeof req.user;
      next();
    });
    app.use("/commandes-fournisseurs", supplierOrderRoutes);
    app.use(validationErrorMiddleware);
    app.use(((error, _req, res, _next) => {
      res.status(error.statusCode ?? error.status ?? 500).json({ code: error.code, message: error.message, details: error.details });
    }) as ErrorRequestHandler);
    const api = request(app);

    const list = await api.get(`${base}/needs`).expect(200);
    expect(list.body.needs).toEqual(expect.arrayContaining(needs.map(id => expect.objectContaining({ id, status: "OPEN", orderId: null }))));
    const { body: created } = await api.post(`${base}/rfqs`).send({
      title: `Appel d’offres test ${suffix}`, supplierIds: suppliers.slice(0, 2),
      lines: needs.slice(0, 2).map(needId => ({ needId, quantities: [1, 2, 4], due: "2027-01-12" })),
    }).expect(response => expect(response.status, JSON.stringify(response.body)).toBe(201));
    expect(created.lines).toHaveLength(2);
    expect(created.lines.map((line: { tiers: { quantity: number }[] }) => line.tiers.map(tier => tier.quantity)))
      .toEqual([[1, 2, 4], [1, 2, 4]]);
    await api.get(`${base}/rfqs/${created.id}`).set("x-test-role", "Magasinier").expect(403);
    await api.post(`${base}/rfqs/${created.id}/suppliers`).send({ supplierIds: [suppliers[2]] }).expect(200);
    expect((await pool.query("SELECT count(*)::int AS n FROM public.commande_fournisseur_ligne WHERE of_id=$1", [of.id])).rows[0].n).toBe(0);
    const pdf = await api.get(`${base}/rfqs/${created.id}/pdf`).expect(200).expect("Content-Type", /application\/pdf/);
    expect(pdf.body.subarray(0, 5).toString()).toBe("%PDF-");

    const mail: CapturedMail[] = [];
    const capture = createServer((incoming, outgoing) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => {
        mail.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        outgoing.setHeader("Content-Type", "application/json");
        outgoing.end(JSON.stringify({ id: `fixture-mail-${mail.length}` }));
      });
    });
    await new Promise<void>(resolve => capture.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("RESEND_API_BASE_URL", `http://127.0.0.1:${(capture.address() as AddressInfo).port}`);
    vi.stubEnv("RESEND_API_KEY", "fixture-key");
    vi.stubEnv("RESEND_FROM", "achat@example.local");
    vi.stubEnv("CERP_E2E_EMAIL_SINK", "1");
    vi.stubEnv("CERP_EMAIL_TEST_MODE", "1");
    try {
      const send = await api.post(`${base}/rfqs/${created.id}/send`).expect(200);
      expect(send.body.suppliers.map((supplier: { sendStatus: string }) => supplier.sendStatus))
        .toEqual(["SENT", "SENT", "SENT"]);
      await api.post(`${base}/rfqs/${created.id}/send`).expect(200);
      expect(mail).toHaveLength(3);
      expect(mail.map(item => item.to[0]).sort()).toEqual([0, 1, 2].map(index => `rfq-${suffix}-${index}@example.local`));
      expect(mail.every(item => item.to.length === 1 && item.attachments.length === 1)).toBe(true);
      expect(mail.every(item => item.text.includes("date de livraison proposée"))).toBe(true);
      const frozenPdf = await api.get(`${base}/rfqs/${created.id}/pdf`).expect(200);
      mail.forEach(item => expect(Buffer.from(item.attachments[0].content, "base64")).toEqual(frozenPdf.body));
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((resolve, reject) => capture.close(error => error ? reject(error) : resolve()));
    }

    const tierIds: string[] = created.lines.map((line: { tiers: { id: string }[] }, index: number) => line.tiers[index].id);
    const offers = tierIds.map((tierId, index) => ({ tierId, price: index === 0 ? 42.123456 : 62.345, delay: 5 + index, supplierReference: `REF-${index}` }));
    const responseUrl = `${base}/rfqs/${created.id}/suppliers/${suppliers[0]}/response`;
    // A first response just before the Paris DST switch anchors all subsequent calendar quotes.
    await pool.query("UPDATE public.material_rfq_suppliers SET responded_at='2026-03-28T23:30:00Z' WHERE rfq_id=$1 AND supplier_id=$2",
      [created.id,suppliers[0]]);
    await api.put(responseUrl).send({ offers: [offers[0]] }).expect(200);
    const calendar = tierIds.map((tierId, i) => ({ tierId, price: offers[i].price, deliveryDate: ["2026-03-30","2026-03-29"][i] }));
    await api.put(responseUrl).send({offers:[calendar[1]]}).expect(200);
    const edited = await api.put(responseUrl).send({offers:[calendar[0]]}).expect(200);
    const expected = calendar.map((quote,index) => ({...quote,delay:1-index,supplierReference:index === 0 ? "REF-0" : "",
      draftPrice:index === 0 ? 42.1235 : 62.345, merchandiseHT:index === 0 ? 42.12 : 124.69}));
    expect(edited.body.suppliers.find((s: {id:string}) => s.id === suppliers[0]).offers)
      .toEqual(expect.arrayContaining(expected));
    for (const deliveryDate of ["2026-03-28","2040-01-01"]) {
      const failure = await api.put(responseUrl).send({offers:[{...calendar[0],price:999},{...calendar[1],deliveryDate}]}).expect(422);
      expect(failure.body).toMatchObject({code:"MATERIAL_RFQ_DELIVERY_DATE_INVALID",details:{tierId:tierIds[1],field:"deliveryDate"}});
    }
    expect((await api.get(`${base}/rfqs/${created.id}`).expect(200)).body.suppliers[0].offers)
      .toEqual(expect.arrayContaining(expected));
    const award = { supplierId: suppliers[0], tierIds, expectedOffers: calendar };
    for (const change of [{price:62.34},{deliveryDate:"2026-03-30"}]) {
      const wrong = await api.post(`${base}/rfqs/${created.id}/award`).send({
        ...award,expectedOffers:[calendar[0],{...calendar[1],...change}],
      }).expect(409);
      expect(wrong.body.code).toBe("MATERIAL_RFQ_TERMS_CHANGED");
      expect((await api.get(`${base}/rfqs/${created.id}`).expect(200)).body.orderId).toBeNull();
    }
    await pool.query("UPDATE public.ordres_fabrication SET quantite_lancee=20 WHERE id=$1", [of.id]);
    const staleAward = await api.post(`${base}/rfqs/${created.id}/award`).send(award).expect(409);
    expect(staleAward.body.code).toBe("MATERIAL_NEED_EXCEEDS_DEMAND");
    const staleOrder = await api.post(`${base}/needs/order`).send({needIds:[needs[2]],supplierId:suppliers[1]}).expect(409);
    expect(staleOrder.body.code).toBe("MATERIAL_NEED_EXCEEDS_DEMAND");
    await pool.query("UPDATE public.ordres_fabrication SET quantite_lancee=50 WHERE id=$1", [of.id]);
    const [awarded, replay] = await Promise.all([
      api.post(`${base}/rfqs/${created.id}/award`).send(award).expect(200),
      api.post(`${base}/rfqs/${created.id}/award`).send(award).expect(200),
    ]);
    expect(awarded.body.rfq.status).toBe("AWARDED");
    expect(awarded.body.commands).toHaveLength(1);
    const { id: order } = awarded.body.commands[0];
    expect(replay.body.commands[0].id).toBe(order);
    const persistedOrder = (await api.get(`/commandes-fournisseurs/${order}`).expect(200)).body;
    expect(persistedOrder.lignes.map((l: {net_ht:number}) => l.net_ht)).toEqual(expected.map(e => e.merchandiseHT));
    await api.put(responseUrl).send({ offers: calendar }).expect(200);
    const unused = { ...calendar[0], tierId: created.lines[0].tiers[2].id, price: 39 };
    await api.put(responseUrl).send({offers:[unused]}).expect(200);
    await api.put(responseUrl).send({offers:[{...unused,price:37},{...calendar[0],tierId:calendar[0].tierId.toUpperCase(),price:40}]}).expect(409);
    const stored = (await api.get(`${base}/rfqs/${created.id}`).expect(200)).body.suppliers[0].offers;
    expect(stored).toEqual(expect.arrayContaining([...expected,expect.objectContaining(unused)]));
    for (const change of [{price:43}, {deliveryDate:"2026-03-31"}, {supplierReference:"NOUVELLE"}]) {
      const refused = await api.put(responseUrl).send({offers:[{...calendar[0],...change}]}).expect(409);
      expect(refused.body.code).toBe("MATERIAL_RFQ_OFFER_AWARDED");
    }
    expect(awarded.body.rfq.suppliers[1].respondedAt).toBeNull();

    await api.post(`${base}/rfqs/${created.id}/suppliers/${suppliers[1]}/attachment`)
      .attach("file", pdf.body, { filename: "Offre tardive.pdf", contentType: "application/pdf" }).expect(200);
    const received = await api.put(`${base}/rfqs/${created.id}/suppliers/${suppliers[1]}/response`).send({ offers }).expect(200);
    expect(received.body.status).toBe("AWARDED");
    expect(received.body.suppliers[1]).toMatchObject({ attachmentName: "Offre tardive.pdf",
      offers: expect.arrayContaining(offers.map(offer => expect.objectContaining({...offer,deliveryDate:expect.any(String)}))) });
    await api.get(`${base}/rfqs/${created.id}/suppliers/${suppliers[1]}/attachment`).expect(200)
      .expect("Content-Disposition", /attachment/);
    await api.post(`${base}/rfqs/${created.id}/award`).send({ supplierId: suppliers[1], tierIds }).expect(409);
    expect((await pool.query(`SELECT c.statut,l.quantite::float8 AS quantity,l.prix_unitaire_ht::float8 AS price,
      l.delai_jours AS delay,l.reference_fournisseur AS reference,l.date_besoin::text AS due,l.date_promesse::text AS promised,
      b.material_need_id,b.besoin_ref,b.quantite_couverte::float8 AS covered
      FROM public.commande_fournisseur c JOIN public.commande_fournisseur_ligne l ON l.commande_id=c.id
      JOIN public.commande_fournisseur_ligne_besoin b ON b.ligne_id=l.id
      WHERE c.id=$1::uuid ORDER BY l.position`, [order])).rows).toEqual(expected.map((offer, index) => ({
      statut: "BROUILLON", quantity: index + 1, price: offer.draftPrice, delay: offer.delay, reference: offer.supplierReference || null,
      due: "2027-01-12", promised: offer.deliveryDate,
      material_need_id: null, besoin_ref: sourceRefs[index], covered: index === 0 ? 3000 : 5500,
    })));

    const afterAward = await api.get(`${base}/needs`).expect(200);
    expect(afterAward.body.needs).toContainEqual(expect.objectContaining({ ofId: of.id, status: "OPEN",
      designation: "Barre synthétique 1", assigned: 2500, quantity: 1 }));

    const rightTariff = randomUUID();
    await pool.query(
      `INSERT INTO public.fournisseur_catalogue
      (id,fournisseur_id,article_id,designation,type,unite,unite_stock,coef_conversion,prix_unitaire,devise,reference_fournisseur,actif)
      VALUES ($1::uuid,$2::uuid,$3::uuid,'Barre 3 m','MATIERE','barre','mm',3000,35,'EUR','BARRE-3000',true),
        ($4::uuid,$2::uuid,$3::uuid,'Autre longueur','MATIERE','barre','mm',3020,14,'EUR','BARRE-3020',true),
        ($5::uuid,$6::uuid,$3::uuid,'Autre fournisseur','MATIERE','barre','mm',3000,12,'USD','AUTRE-FOURNISSEUR',true)`,
      [rightTariff, suppliers[2], articles[0].id, randomUUID(), randomUUID(), suppliers[0]],
    );

    const direct = { needIds: [needs[2]], supplierId: suppliers[2] };
    const ordered = await api.post(`${base}/needs/order`).send(direct).expect(200);
    const orderedAgain = await api.post(`${base}/needs/order`).send(direct).expect(200);
    expect(ordered.body.commands).toHaveLength(1);
    expect(orderedAgain.body).toEqual(ordered.body);
    const priced = await api.get("/commandes-fournisseurs/" + ordered.body.commands[0].id).expect(200);
    expect(priced.body.lignes).toEqual([expect.objectContaining({
      article_id: articles[0].id, catalogue_id: rightTariff, unite: "barre", unite_stock: "mm",
      coef_conversion: 3000, quantite: 1, prix_unitaire_ht: 35, net_ht: 35,
    })]);
    expect(priced.body.devise).toBe("EUR");

    const withoutPrice = await api.post(`${base}/needs/order`).send({ needIds: [needs[3]], supplierId: suppliers[1] }).expect(200);
    const manual = await api.get("/commandes-fournisseurs/" + withoutPrice.body.commands[0].id).expect(200);
    expect(manual.body.lignes).toEqual([expect.objectContaining({
      catalogue_id: null, unite: "barre", unite_stock: "mm", coef_conversion: 3000,
      quantite: 1, prix_unitaire_ht: null,
    })]);
  }, 30_000);
});
