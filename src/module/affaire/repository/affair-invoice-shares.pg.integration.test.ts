import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { paymentShareSql } from "./affair-invoice-shares.sql";

const target = process.env.CERP_FINANCIAL_CUTOVER_INTEGRATION_URL;
describe.skipIf(!target || target !== process.env.DATABASE_URL)("affair shares on isolated PostgreSQL", () => {
  it("allocates only the net of targeted credits, keeps every cent, and ignores input order", async () => {
    const url = new URL(target!);
    expect(["127.0.0.1", "localhost"]).toContain(url.hostname);
    expect(url.port).toBe("55471");
    expect(url.pathname).toBe("/cerp_financial_gate_1710");
    const pg = new Client({ connectionString: url.toString() });
    await pg.connect();
    try {
      await pg.query("BEGIN READ ONLY");
      expect((await pg.query("SELECT current_database() AS db")).rows[0].db).toBe("cerp_financial_gate_1710");
      const amounts = async (rows: number[][], payment: string) => {
        const { rows: split } = await pg.query<{ cents: number }>(`
          SELECT ((${paymentShareSql})*100)::int AS cents
          FROM jsonb_array_elements($1::jsonb) line
          CROSS JOIN LATERAL (SELECT (line->>0)::int AS affair_id,
            (line->>1)::numeric AS total_ttc, (line->>2)::numeric AS credit_ttc) weights
          CROSS JOIN (SELECT $2::numeric AS total_paye_ttc) pay
          WINDOW invoice_parts AS (ORDER BY affair_id NULLS LAST)
          ORDER BY affair_id`, [JSON.stringify(rows), payment]);
        return split.map(x => x.cents);
      };
      const fixture = [[102,198,39.6], [100,230.4,0]];
      expect(await amounts(fixture, "100.00")).toEqual([5926, 4074]);
      expect(await amounts(fixture.slice().reverse(), "100.00")).toEqual([5926, 4074]);
      expect(await amounts(fixture, "388.80")).toEqual([23040, 15840]);
      expect(await amounts([[1, 150, 150], [2, 100, 0]], "50")).toEqual([0,5000]);
      const thirds = [[1,100,0],[2,100,0],[3,100,0]];
      for (const [amount, cents] of [["0.01",1],["0.02",2],["49.99",4999],["-35.02",-3502]] as const) {
        expect((await amounts(thirds, amount)).reduce((a,b) => a+b,0)).toBe(cents);
      }
    } finally {
      await pg.query("ROLLBACK");
      await pg.end();
    }
  });
});
