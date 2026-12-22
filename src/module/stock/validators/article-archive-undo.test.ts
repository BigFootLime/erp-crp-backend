import { describe, expect, it } from "vitest";
import { reactivateArticleSchema } from "./stock.validators";

const piece = "040decf2-4c41-4f20-8754-57430a8077cd";
const parse = (history_id: unknown, visa = true, piece_id = piece) =>
  reactivateArticleSchema.safeParse({
    body: {
      expected_row_version: 2,
      undo: { piece_id, history_id, visa, reason: "Annulation de la recette" },
    },
  });

describe("joint archive undo proof", () => {
  it.each([42, "42", "9223372036854775807", piece])("keeps the exact history key %s", (key) => {
    const result = parse(key);
    expect(result.success && result.data.body.undo?.history_id).toBe(String(key));
  });
  it.each([null, 0, -1, 1.5, 2 ** 53, "0", "01", " 1", "1.5", "1e2", "9223372036854775808", "", {}])(
    "rejects malformed or inexact keys %j", (key) => expect(parse(key).success).toBe(false),
  );
  it("still requires a visa and a UUID for the linked piece", () => {
    expect(parse("42", false).success).toBe(false);
    expect(parse("42", true, "42").success).toBe(false);
  });
});
