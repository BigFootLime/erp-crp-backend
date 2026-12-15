import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { reconcileCommandeQualityMilestoneInTransaction } from "./commande-quality-milestone.repository";
import { repoApplyCommandeWorkflowMilestone } from "./commande-client.repository";
import { HttpError } from "../../../utils/httpError";

vi.mock("./commande-client.repository", () => ({
  repoEnsureCommandeWorkflowCheckpoints: vi.fn(),
  repoApplyCommandeWorkflowMilestone: vi.fn(),
}));
vi.mock("../../../shared/realtime/realtime-outbox.service", () => ({
  enqueueAppNotificationCreated: vi.fn(), enqueueEntityChanged: vi.fn(),
}));

function fixture(status: string, checkpoint: string, openNc = 0, unreleased = 0, stock?: boolean) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("WITH stock_outputs AS")) return { rows: [{ covered: stock }] };
    if (sql.includes("SET status = 'skipped'")) return { rows: [] };
    if (sql.includes("FROM public.commande_historique")) return { rows: [{ nouveau_statut: status }] };
    if (sql.includes("FROM public.commande_client_workflow_checkpoint")) return { rows: [{ checkpoint_code: "quality_control", status: checkpoint }, { checkpoint_code: "delivery", status: checkpoint === "done" ? "active" : "pending" }, { checkpoint_code: "archive", status: "pending" }] };
    if (sql.includes("WITH active_of AS")) return { rows: [{ total: 2, open_nc: openNc, unreleased }] };
    if (sql.includes("FOR UPDATE")) return { rows: [{ id: 17, internal_stock: stock !== undefined }] };
    throw new Error("Unexpected quality SQL");
  });
  return { query } as unknown as Pick<PoolClient, "query">;
}

describe("synchronisation du contrôle qualité de la commande", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["EN_PRODUCTION", "active", 0, 0],
    ["PRODUCTION_TERMINEE", "blocked", 0, 0],
    ["PRODUCTION_TERMINEE", "active", 1, 0],
    ["PRODUCTION_TERMINEE", "active", 0, 1],
    ["PRET_LIVRAISON", "done", 0, 0],
  ] as const)("préserve l'étape %s / %s avec %i NC et %i OF non libérés", async (status, checkpoint, openNc, unreleased) => {
    await reconcileCommandeQualityMilestoneInTransaction(fixture(status, checkpoint, openNc, unreleased), 17, 9);
    expect(repoApplyCommandeWorkflowMilestone).not.toHaveBeenCalled();
  });

  it("ouvre la livraison uniquement après les libérations nécessaires", async () => {
    vi.mocked(repoApplyCommandeWorkflowMilestone).mockResolvedValue({
      changed: true, ancien_statut: "PRODUCTION_TERMINEE", nouveau_statut: "PRET_LIVRAISON",
      history_id: 52, notifications: [],
    });
    await reconcileCommandeQualityMilestoneInTransaction(fixture("PRODUCTION_TERMINEE", "active"), 17, 9);
    expect(repoApplyCommandeWorkflowMilestone).toHaveBeenCalledWith(expect.objectContaining({
      commande_id: 17, user_id: 9, cause: "quality_sync", nouveau_statut: "PRET_LIVRAISON",
      completed_checkpoint_codes: ["quality_control"], active_checkpoint_code: "delivery",
    }));
  });

  it.each([
    ["PRODUCTION_TERMINEE", "active"],
    ["CONTROLE_QUALITE", "active"],
    ["PRET_LIVRAISON", "done"],
  ])("constate le stock interne sans BL à partir de %s", async (status, checkpoint) => {
    vi.mocked(repoApplyCommandeWorkflowMilestone).mockResolvedValue({
      changed: true, ancien_statut: "PRODUCTION_TERMINEE", nouveau_statut: "MIS_EN_STOCK",
      history_id: 53, notifications: [],
    });
    const tx = fixture(status, checkpoint, 0, 0, true);
    await reconcileCommandeQualityMilestoneInTransaction(tx, 17, 9);
    expect(repoApplyCommandeWorkflowMilestone).toHaveBeenCalledWith(expect.objectContaining({
      cause: "internal_stock_receipt", nouveau_statut: "MIS_EN_STOCK",
      completed_checkpoint_codes: ["quality_control"], active_checkpoint_code: "archive",
    }));
    expect(tx.query).toHaveBeenCalledWith(expect.stringContaining("SET status = 'skipped'"), [17, 9]);
  });

  it.each([
    ["PRODUCTION_TERMINEE", "active", 0, 0, false],
    ["PRODUCTION_TERMINEE", "active", 0, 1, true],
    ["PRODUCTION_TERMINEE", "active", 1, 0, true],
    ["CONTROLE_QUALITE", "blocked", 0, 0, true],
    ["MIS_EN_STOCK", "done", 0, 0, true],
    ["ARCHIVE", "done", 0, 0, true],
  ] as const)("ne clôt pas une seconde fois ou sans toutes les preuves %s / %s", async (s, cp, nc, pending, stock) => {
    await reconcileCommandeQualityMilestoneInTransaction(fixture(s, cp, nc, pending, stock), 17, 9);
    expect(repoApplyCommandeWorkflowMilestone).not.toHaveBeenCalled();
  });

  it("remonte un échec de stockage de l'historique", async () => {
    const error = new HttpError(500, "WRITE_FAILED", "indisponible");
    vi.mocked(repoApplyCommandeWorkflowMilestone).mockRejectedValueOnce(error);
    await expect(reconcileCommandeQualityMilestoneInTransaction(fixture("PRODUCTION_TERMINEE", "active"), 17, 9))
      .rejects.toBe(error);
  });
});
