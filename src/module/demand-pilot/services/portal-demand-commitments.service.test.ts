import { beforeEach, describe, expect, it, vi } from "vitest";
import { portalDemandDate, readPortalCommitments } from "./portal-demand-commitments.service";
const query = vi.hoisted(() => vi.fn());
vi.mock("../../../config/database", () => ({ default: { query } }));

const identity = { clientId: "002", accountId: "user" };
const demand = { id: "revision", kind: "FIRM", status: "MATERIALIZED", accepted_need_date: "2027-01-05" } as const;
beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
});

describe("engagements prouvés pour le portail client", () => {
  it("une seule lecture sur la page en éliminant les doublons, les propositions et les prévisions", async () => {
    const rows = Array.from({ length: 198 }, (_, i) => ({ ...demand, id: "r" + i }));
    await readPortalCommitments(identity, [
      ...rows, rows[0], { ...demand, status: "REVIEW" }, { ...demand, kind: "FORECAST" },
    ]);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][1]).toEqual(["002", "user", rows.map(r => r.id)]);
  });
  it("différencie une seule date ouverte, plusieurs dates et une preuve absente", async () => {
    query.mockResolvedValue({ rows: [
      { revision_id: "r1", agreed_date: "2027-03-08" },
      { revision_id: "r2", agreed_date: null },
    ] });
    const rows = ["r1", "r2", "r3"].map(id => ({ ...demand, id }));
    const proof = await readPortalCommitments(identity, rows);
    expect(rows.map(row => portalDemandDate(row, proof))).toEqual([
      { commitment_status: "AR_ENGAGE", accepted_need_date: "2027-03-08" },
      { commitment_status: "PROMESSE_FRACTIONNEE", accepted_need_date: null },
      { commitment_status: "ENGAGEMENT_NON_DISPONIBLE", accepted_need_date: null },
    ]);
  });
  it.each([
    { kind: "FORECAST" }, { status: "ACCEPTED_PENDING_MATERIALIZATION" },
    { status: "PENDING" }, { status: "REVIEW" }, { status: "REJECTED" }, { status: "ACCEPTED" },
  ] as const)("ne convertit pas une proposition ou prévision en engagement %j", async patch => {
    const other = { ...demand, ...patch };
    const proof = await readPortalCommitments(identity, [other]);
    expect(query).not.toHaveBeenCalled();
    expect(portalDemandDate(other, proof)).toEqual({ accepted_need_date: "2027-01-05" });
  });
  it("vérifie l’identité d’échéance et de commande sans imposer un contrat à un ferme indépendant", async () => {
    await readPortalCommitments(identity, [demand]);
    const sql = query.mock.calls[0][0];
    for (const fragment of [
      "d.client_id=$1 AND d.id=ANY($3::uuid[])", "d.kind='FIRM' AND d.status='MATERIALIZED'",
      "b.client_id=d.client_id", "b.external_site=d.external_site", "b.external_order_key=d.external_order_key",
      "b.external_line_key=d.external_line_key", "b.external_schedule_key=d.external_schedule_key",
      "b.article_id=d.article_id", "b.contract_id IS NOT DISTINCT FROM d.contract_id",
      "b.contract_line_id IS NOT DISTINCT FROM d.contract_line_id", "root.id=b.promise_root_id",
      "c.id=root.commande_id AND c.client_id=d.client_id", "l.id=root.line_id AND l.commande_id=c.id AND l.article_id=b.article_id",
      "c.order_type<>'INTERNE'", "ch.nouveau_statut", "newer.revision_no>d.revision_no",
    ]) expect(sql).toContain(fragment);
    expect(sql).not.toContain("c.statut");
  });
  it("exige le compte actif, le site de demande et le bon destinataire avec preuve, même hors CARCO", async () => {
    await readPortalCommitments(identity, [demand]);
    const sql = query.mock.calls[0][0];
    for (const fragment of [
      "account.id=$2::uuid", "account.client_id=d.client_id AND account.status='ACTIVE'",
      "access.portal_account_id=account.id AND access.external_site=d.external_site",
      "deposit.carco_review_id IS NULL", "deposit.submitted_by_portal_account_id=account.id",
      "review.id=deposit.carco_review_id", "review.received_portal_account_id=account.id",
      "delivery_promise_site_evidence site ON site.root_id=root.id", "site.delivery_address_id=c.destinataire_id",
      "allowed.account_id=account.id", "allowed.delivery_address_id=site.delivery_address_id",
    ]) expect(sql).toContain(fragment);
    expect(sql).not.toMatch(/INSERT INTO|UPDATE |DELETE |FOR SHARE|accepted_need_date/);
  });
  it("regroupe les expéditions par partie avant de compter les différentes dates encore dues", async () => {
    await readPortalCommitments(identity, [demand]);
    const sql = query.mock.calls[0][0];
    expect(sql).toContain("part.retired_at IS NULL");
    expect(sql).toContain("shipment.part_id=part.id");
    expect(sql).toContain("GROUP BY d.id,part.id,part.due_date,part.quantity");
    expect(sql).toContain("HAVING part.quantity>COALESCE(sum(shipment.quantity),0)");
    expect(sql).toContain("CASE WHEN count(DISTINCT due_date)=1 THEN min(due_date)::text END");
  });
});
