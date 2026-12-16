import { describe, expect, it, vi } from "vitest";
import { archiveClaimedAuthoritativePdf } from "../shared/authoritative-documents/authoritative-document.service";
import type { ArchiveQueueItem } from "../shared/authoritative-documents/authoritative-document.types";
import * as ged from "../module/ged/repository/ged.repository";
import * as archives from "../shared/authoritative-documents/authoritative-document.repository";

vi.mock("../module/ged/services/ged-vault.service", () => ({
  computeSha256: () => "hash",
  writeBlob: async (bytes: Buffer) => ({ sha256: "hash", size_bytes: bytes.length, storage_key: "test" }),
}));
vi.mock("../module/ged/repository/ged.repository", () => ({
  repoLockGedBlobSha256: vi.fn(), repoUpsertBlob: async () => ({ id: "blob" }),
  repoAddVersion: async () => ({ version_id: "new" }),
  repoSetVersionStatus: vi.fn(), repoSetCurrentVersion: vi.fn(),
  repoObsoletePreviousApplicable: vi.fn(), repoAddLink: vi.fn(), repoLogAccess: vi.fn(),
}));
vi.mock("../shared/authoritative-documents/authoritative-document.repository", () => ({
  repoAssertAuthoritativePdfClaim: vi.fn(), repoFindLatestGedDocumentForAuthoritativePdf: vi.fn(async () => "document"),
  repoMarkAuthoritativePdfArchived: vi.fn(),
}));

describe("Ordre des éditions du bon fournisseur", () => {
  it.each([1, 3])("traite la v%i après la v2 approuvée", async documentVersion => {
    vi.clearAllMocks();
    const item = { archive: { entityType: "commande-fournisseur", entityId: "test-order",
      documentKind: "SUPPLIER_PURCHASE_ORDER", documentVersion, actorUserId: 1 } } as ArchiveQueueItem;
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      if (sql.includes("pg_advisory_xact_lock")) {
        expect(archives.repoFindLatestGedDocumentForAuthoritativePdf).not.toHaveBeenCalled();
        return { rows: [] };
      }
      expect(sql).toContain("document_version>$5");
      expect(args).toEqual(["commande-fournisseur","test-order","SUPPLIER_PURCHASE_ORDER","document",documentVersion]);
      return { rows: documentVersion < 2 ? [{}] : [] };
    });
    const tx = { query } as unknown as Parameters<typeof archiveClaimedAuthoritativePdf>[0];
    await archiveClaimedAuthoritativePdf(tx,item,Buffer.from("%PDF-test"));
    expect(query).toHaveBeenCalledTimes(2);
    expect(ged.repoSetVersionStatus).toHaveBeenCalledWith(tx, "new", documentVersion < 2 ? "OBSOLETE" : "APPLICABLE", 1);
    expect(ged.repoSetCurrentVersion).toHaveBeenCalledTimes(documentVersion < 2 ? 0 : 1);
    expect(ged.repoObsoletePreviousApplicable).toHaveBeenCalledTimes(documentVersion < 2 ? 0 : 1);
    expect(archives.repoMarkAuthoritativePdfArchived).toHaveBeenCalledOnce();
  });
});
