import { describe, expect, it } from "vitest";
import { avoirPreviewBodySchema, financeArchiveParamsSchema } from "./workflow.validators";

describe("official Finance documents", () => {
  it("accepts the complete archive route and rejects unrelated or malformed identifiers", () => {
    const documentId = "fbd350da-de98-4a8b-a9b8-769e94bd1eae";
    expect(financeArchiveParamsSchema.parse({ id: "17", documentId })).toEqual({ id: 17, documentId });
    expect(financeArchiveParamsSchema.safeParse({ id: "17", documentId: "17" }).success).toBe(false);
    expect(financeArchiveParamsSchema.safeParse({ id: "17", documentId, other: 1 }).success).toBe(false);
  });

  it("normalizes persisted bigint references to the same credit selection as the preview", () => {
    const body = { facture_id: "7", reason_code: "COMMERCIAL_GESTURE", reason: "Geste commercial",
      lines: [{ facture_line_id: "15", quantity: "1.000" }] };
    expect(avoirPreviewBodySchema.parse(body)).toMatchObject({ facture_id: 7, lines: [{ facture_line_id: 15 }] });
  });
});
