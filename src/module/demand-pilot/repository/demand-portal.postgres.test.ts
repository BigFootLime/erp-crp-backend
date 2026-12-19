import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { repoPath } from "../../../__tests__/helpers/repo-paths";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";
import pool from "../../../config/database";
import router from "../routes/demand-pilot-portal.routes";
import { signPortalSession } from "../../client-portal/domain/client-portal-security";
import { createPilotFixtureArticle, createPilotFixtureClient } from "../../../__tests__/fixtures/demand-pilot.fixture";
import { seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import { decideDemand } from "./demand-pilot.repository";
import { processAgreedCounterOffer } from "../services/demand-counter.worker";
import { industrialTx } from "../../planning/services/industrial-runs.service";
import { saveArticleMapping } from "./demand-mapping.repository";
import { bindCarco, getCarco, submitCarco } from "../services/carco-review.service";
import { configureStockLane } from "../../stock/repository/stock-lanes.repository";
import { processDemandReceivedEmail } from "../services/demand-received-email.worker";
import { sendTransactionalEmail } from "../../../shared/email/resend.service";
vi.mock("../../../shared/email/resend.service", () => ({
  sendTransactionalEmail: vi.fn().mockResolvedValue({ ok: true, id:"fake-demand-message" }),
}));
const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated =
  process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_DEMAND_POSTGRES_TEST === "1" &&
  url.pathname === "/cerp_test" &&
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
const app = express()
  .use(express.json())
  .use("/api/v1/client-portal/demand", router);
app.use(((
  e: { status?: number; code?: string },
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction,
) => {
  res.status(e.status ?? 500).json({ code: e.code });
}) as express.ErrorRequestHandler);
const base = "/api/v1/client-portal/demand",
  client = "PQA",
  code = "QA-" + randomUUID(),
  account = randomUUID(),
  article = randomUUID(),
  site = code;
let token: string,
  actor: number,
  contract: string,
  technical: Awaited<ReturnType<typeof createPilotFixtureArticle>>,
  oldSecret: string | undefined;
describe.skipIf(!isolated)(
  "Demand via authenticated customer routes on isolated PostgreSQL",
  () => {
    beforeAll(async () => {
      oldSecret = process.env.CLIENT_PORTAL_JWT_SECRET;
      process.env.CLIENT_PORTAL_JWT_SECRET = randomBytes(40).toString("hex");
      actor = (
        await pool.query(
          "SELECT id FROM public.users WHERE is_superadmin LIMIT 1",
        )
      ).rows[0].id;
      await industrialTx(async (tx) => {
        await tx.query(
          "INSERT INTO clients(client_id,client_code,company_name) VALUES($1::text,$1::text,'Test portail isolé') ON CONFLICT(client_id) DO NOTHING",
          [client],
        );
        technical = await createPilotFixtureArticle(
          tx,
          client,
          actor,
          article,
          code,
        );
        contract = randomUUID();
        await tx.query(
          "INSERT INTO client_contracts(id,client_id,reference,title,status,created_by,updated_by) VALUES($1,$2,$3,'Portail de recette','ACTIVE',$4,$4)",
          [contract, client, code, actor],
        );
        await tx.query(
          `INSERT INTO client_contract_lines(contract_id,article_id,root_article_id,unit_id,replenishment_qty,configured_code,configured_designation,configured_indice,configured_piece_technique_version_id)
    SELECT $1,$2,$2,id,1,$3,'Article de test','A',$4 FROM public.units WHERE code='u'`,
          [contract, article, code, technical.version],
        );
        await tx.query(
          `INSERT INTO client_portal_accounts(id,client_id,email,email_normalized,display_name,password_hash,status,activated_at,created_by,updated_by)
     VALUES($1,$2,$3,$3,'Compte de test',$4,'ACTIVE',now(),$5,$5)`,
          [account, client, account + "@invalid.test", "x".repeat(60), actor],
        );
        await tx.query(
          "INSERT INTO client_portal_demand_sites(portal_account_id,external_site,created_by_user_id) VALUES($1,$2,$3)",
          [account, site, actor],
        );
        await saveArticleMapping(
          tx,
          {
            client_id: client,
            article_id: article,
            external_code: code + "-EXT",
            external_unit: "PCE",
            units_per_external: 1,
          },
          actor,
        );
      });
      token = signPortalSession({
        accountId: account,
        clientId: client,
        sessionEpoch: 0,
      });
    });
    afterAll(async () => {
      if (oldSecret === undefined) delete process.env.CLIENT_PORTAL_JWT_SECRET;
      else process.env.CLIENT_PORTAL_JWT_SECRET = oldSecret;
      await pool.end();
    });
    it("rejects cross-site/manual submissions; requires agreement to the exact dated counter-offer", async () => {
      const row = {
        external_site: site,
        external_order_key: "CDE",
        external_line_key: "10",
        external_schedule_key: "A",
        source_version: "r1",
        source_as_of: "2027-01-04T09:00:00Z",
        article_code: code + "-EXT",
        unit: "PCE",
        kind: "FORECAST",
        quantity: 7,
        source_customer_stock_quantity: 0,
        quantity_basis: "REMAINING",
        need_date: "2027-02-05",
        contract_reference: code,
      };
      const post = (path: string, body: unknown, key = randomUUID()) =>
        request(app)
          .post(base + path)
          .set("Authorization", "Bearer " + token)
          .set("Idempotency-Key", key)
          .send(body as object);
      await request(app).get(base).expect(401);
      await post("/manual", {
        rows: [{ ...row, external_site: site + "-B" }],
      }).expect(403);
      await pool.query(
        "INSERT INTO public.notification_routing(topic,user_id) VALUES('CLIENT_DEMAND_RECEIVED',$1) ON CONFLICT DO NOTHING",
        [actor],
      );
      const importKey = randomUUID();
      const created = await (async () => {
        vi.stubEnv("CERP_CLIENT_DEMAND_EMAILS","1");
        vi.stubEnv("RESEND_API_KEY","fixture-no-network");
        vi.stubEnv("RESEND_FROM","fixture@example.invalid");
        try {
          const saved = await post("/manual", { rows: [row] }, importKey).expect(201);
          await post("/manual", { rows: [row] }, importKey).expect(200);
          expect(await processDemandReceivedEmail()).toBe(true);
          expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
          expect(sendTransactionalEmail).toHaveBeenCalledWith(expect.objectContaining({
            subject:"Nouvelles échéances client à examiner dans CERP",
            idempotencyKey:expect.stringMatching(/^client-demand-notification:/),
          }));
          return saved;
        } finally { vi.unstubAllEnvs(); }
      })();
      const notifications = await pool.query(
        "SELECT action_url,module_key FROM public.app_notifications WHERE dedupe_key=$1",
        ["CLIENT_DEMAND_RECEIVED:demand:" + created.body.import_id],
      );
      expect(notifications.rows).toEqual([{
        action_url: "/commandes?view=adv&demand_client=" + client,
        module_key: "commandes-clients",
      }]);
      const forecastList = await request(app).get(base + "?kind=FORECAST&page_size=1")
        .set("Authorization", "Bearer " + token).expect(200);
      expect(forecastList.body.pagination.total).toBe(1);
      expect(forecastList.body.data[0].customer_stock).toEqual({
        quantity: 0, unit: "PCE", as_of: "2027-01-04T09:00:00.000Z",
      });
      expect(forecastList.body.data[0].crp_stock).toEqual({ quantity: "0", unit: "U" });
      const firmList = await request(app).get(base + "?kind=FIRM")
        .set("Authorization", "Bearer " + token).expect(200);
      expect(firmList.body.pagination.total).toBe(0);
      const id = (
        await pool.query(
          "SELECT id FROM demand_pilot_revisions WHERE import_id=$1",
          [created.body.import_id],
        )
      ).rows[0].id;
      await decideDemand({
        clientId: client,
        id,
        expectedVersion: 1,
        action: "COUNTER",
        confirmedNeedDate: "2027-02-15",
        reason: "Fermeture atelier",
        actor: { userId: actor },
        idempotencyKey: randomUUID(),
      });
      const read = await request(app)
        .get(base + "/" + id)
        .set("Authorization", "Bearer " + token)
        .expect(200);
      expect(read.body.data.need_date).toBe("2027-02-05");
      expect(read.body.data.counter_offer.due_date).toBe("2027-02-15");
      expect(read.body.data.planner_evidence).toBeUndefined();
      await post("/" + id + "/response", {
        expected_version: 1,
        response: "ACKNOWLEDGE",
        counter_id: randomUUID(),
      }).expect(409);
      const key = randomUUID(),
        ack = {
          expected_version: 1,
          response: "ACKNOWLEDGE",
          counter_id: read.body.data.counter_offer.id,
        };
      await post("/" + id + "/response", ack, key).expect(200);
      const replay = await post("/" + id + "/response", ack, key).expect(200);
      expect(replay.body.replayed).toBe(true);
      await processAgreedCounterOffer();
      const decision = (
        await pool.query(
          "SELECT need_date::text,accepted_need_date::text FROM demand_pilot_revisions WHERE id=$1",
          [id],
        )
      ).rows[0];
      expect(decision).toEqual({
        need_date: "2027-02-05",
        accepted_need_date: "2027-02-15",
      });
    });
    it("publishes only released, unreserved CRP stock of an exclusive customer article", async () => {
      const otherClient = await createPilotFixtureClient(pool, "G", "Autre client de recette");
      const seed = async (suffix: string, quantity: number) => {
        const stock = await seedWorkbenchStock({
          article, ...technical, audit: { user_id: actor }, code: "PORTAIL-" + suffix + "-" + code.slice(3, 13),
        }, quantity);
        await configureStockLane(stock.location, {
          lane: "FREE", expected_version: 0, default_destination: false,
          request_id: randomUUID(), reason: "Stock libre de recette portail",
        }, actor);
        return stock;
      };
      await seed("CRP", 8);
      const customerLot = await seed("TIERS", 11);
      await pool.query("UPDATE public.lots SET client_proprietaire_id=$1 WHERE id=$2", [otherClient, customerLot.lot]);
      const get = () => request(app).get(base + "?kind=FORECAST").set("Authorization", "Bearer " + token).expect(200);
      expect((await get()).body.data[0].crp_stock).toEqual({ quantity: "8", unit: "U" });
      await pool.query("INSERT INTO public.article_client_links(article_id,client_id,created_by) VALUES($1,$2,$3)", [article, otherClient, actor]);
      expect((await get()).body.data[0].crp_stock).toBeUndefined();
    });
    it("qualifies a synthetic seven-sheet workbook only after the customer and ADV choose its scope", async () => {
      const externalSite = site + "-CARCO";
      const scope = { clientId: client, site: externalSite };
      await industrialTx(async tx => {
        await tx.query("INSERT INTO client_portal_demand_sites(portal_account_id,external_site,created_by_user_id) VALUES($1,$2,$3)", [account, externalSite, actor]);
        await saveArticleMapping(tx, { client_id: client, article_id: article, external_code: "VISION-MAKE-SYNTHETIC", external_unit: "PCE", units_per_external: 1 }, actor);
      });
      const bytes = readFileSync(repoPath("test-support", "demand", "carco-synthetic.xlsx"));
      // Excel preserves the trailing space. The preview must resolve the sheet
      // and report its missing remaining balance, without prompting for it again.
      const preview = await request(app).post(base + "/preview").set("Authorization", "Bearer " + token)
        .field("source", "VISION_SYSTEMS").field("external_site", externalSite).field("source_version", "W1")
        .field("source_as_of", "2026-12-01T10:00:00Z").field("sheet_name", "Planning de DECEMBRE ")
        .attach("file", bytes, {filename:"synthetic.xlsx",contentType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"})
        .expect(422);
      expect(preview.body.code).toBe("CARCO_SHEET_INCOMPLETE");
      const deposit = (sheet?: string) => {
        const upload = request(app).post(base + "/carco").set("Authorization", "Bearer " + token)
          .field("external_site", externalSite).field("source_version", "W1")
          .field("source_as_of", "2026-12-01T10:00:00Z").field("complete_snapshot", "true");
        if (sheet) upload.field("sheet_name", sheet);
        return upload.attach("file", bytes, { filename: "synthetic.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      };
      expect((await deposit().expect(422)).body.code).toBe("CARCO_SHEET_CHOICE_REQUIRED");
      expect((await deposit("Planning de DECEMBRE ").expect(422)).body.code).toBe("CARCO_SHEET_INCOMPLETE");
      expect((await pool.query("SELECT count(*)::int AS n FROM public.carco_reviews WHERE client_id=$1 AND external_site=$2", [client, externalSite])).rows[0].n).toBe(0);
      const { body: receipt } = await deposit("Planning de NOVEMBRE").expect(200);
      expect(receipt.workbook_selection.sheet_name).toBe("Planning de NOVEMBRE");
      expect(receipt.workbook_selection.excluded_sheets).toHaveLength(6);
      expect((await deposit("Planning de NOVEMBRE").expect(200)).body.id).toBe(receipt.id);
      await deposit("au 12-11-2026").expect(409);
      const first = (await getCarco(scope, receipt.id))!;
      expect(first.complete).toBe(false);
      expect(first.ready).toHaveLength(0);
      await expect(submitCarco(scope, receipt.id, actor, randomUUID(), first.qualification_hash)).rejects.toMatchObject({code:"CARCO_NOT_READY"});
      await bindCarco(scope, receipt.id, 2, "S1", actor);
      const qualified = (await getCarco(scope, receipt.id))!;
      expect(qualified.workbook_selection).toEqual(receipt.workbook_selection);
      expect(qualified.ready).toMatchObject([{ quantity:9, quantity_basis:"REMAINING", need_date:"2027-01-01", source_confirmed_date:"2027-01-04" }]);
      expect(await submitCarco(scope, receipt.id, actor, randomUUID(), qualified.qualification_hash)).toMatchObject({created:1, missing:0});
    });
    it("limits the return file to the account that deposited the scoped report", async () => {
      const other = randomUUID();
      await industrialTx(async (tx) => {
        await tx.query(
          `INSERT INTO public.client_portal_accounts(id,client_id,email,email_normalized,display_name,password_hash,status,activated_at,created_by,updated_by)
           VALUES($1,$2,$3,$3,'Second compte fixture',$4,'ACTIVE',now(),$5,$5)`,
          [other, client, other + "@invalid.test", "x".repeat(60), actor],
        );
        await tx.query(
          "INSERT INTO public.client_portal_demand_sites(portal_account_id,external_site,created_by_user_id) VALUES($1,$2,$3)",
          [other, site, actor],
        );
      });
      const otherToken = signPortalSession({ accountId: other, clientId: client, sessionEpoch: 0 });
      const file = Buffer.from([
        "LIEU_EXP_FO;ARTICLE;NUM_CDE;TYPE_CDE;QTE_CDE;QTE_SOLDE;DATE_DEMANDEE;DATE_CONF;DATE_BESOIN",
        "FOURNISSEUR;LOCAL;CMD-1;Cde Fermee;5;5;2030-03-15;;2030-03-01",
      ].join("\n"));
      const deposit = (session: string) => request(app)
        .post(base + "/carco")
        .set("Authorization", "Bearer " + session)
        .field("external_site", site)
        .field("source_version", "fixture-ar")
        .field("source_as_of", "2030-02-01T09:00:00Z")
        .attach("file", file, { filename: "demande.csv", contentType: "text/csv" });
      const { body: { id } } = await deposit(token).expect(200);
      expect((await deposit(token).expect(200)).body.id).toBe(id);
      await deposit(otherToken).expect(409);
      const route = base + "/carco/" + id + "/return";
      await request(app).get(route).expect(401);
      await request(app).get(route).set("Authorization", "Bearer " + otherToken).expect(404);
      const result = await request(app).get(route).set("Authorization", "Bearer " + token).expect(200);
      expect(result.headers["content-type"]).toMatch(/^text\/csv/);
      expect(result.text).toContain("CLAYENS_AR_NO_BINDING");
      const { body: { items } } = await request(app).get(base + "/carco")
        .set("Authorization", "Bearer " + token).expect(200);
      expect(items).toContainEqual(expect.objectContaining({ id, processed: false, latest: true }));
      await pool.query("DELETE FROM public.client_portal_demand_sites WHERE portal_account_id=$1 AND external_site=$2", [account, site]);
      await request(app).get(route).set("Authorization", "Bearer " + token).expect(404);
    });
  },
);
