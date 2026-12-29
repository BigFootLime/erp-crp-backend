import { Pool } from "pg";
import { describe, it, expect } from "vitest";
import { OBSERVED_OPERATOR_SECONDS_SQL } from "../module/production/repository/operation-observed-time.sql";

const url = process.env.CERP_MARGIN_RECIPE_DATABASE_URL;
const isolated = process.env.CERP_E2E_ISOLATED === "1" && url && new URL(url).hostname === "127.0.0.1";
describe.skipIf(!isolated)("Temps observé de la phase",()=>{
  it("cumule les secondes sans doubler les miroirs ni compter les pauses et chronos rejetés ou ouverts",async()=>{
    const db=new Pool({connectionString:url,max:1});
    try {
      await db.query("BEGIN");
      await db.query(`
        CREATE TEMP TABLE production_activity_categories(code text,counts_operator_time boolean);
        INSERT INTO production_activity_categories VALUES('PRODUCTION',true),('PAUSE',false),('AUTO_MACHINE',false);
        CREATE TEMP TABLE production_pointages(id int,operation_id int,status text,activity_code text,
          start_ts timestamptz,end_ts timestamptz,duration_minutes integer);
        INSERT INTO production_pointages
          SELECT id,operation_id,status,activity,'2026-12-28T07:00Z'::timestamptz,
            '2026-12-28T07:00Z'::timestamptz+elapsed*interval '1 second',round(elapsed/60.0)
          FROM (VALUES
            (1,11,'DONE','PRODUCTION',8.425),(2,11,'DONE','PRODUCTION',0.15),
            (3,11,'RUNNING','PRODUCTION',NULL),(4,11,'REJECTED','PRODUCTION',20),
            (5,11,'DONE','PAUSE',60),(6,11,'DONE','AUTO_MACHINE',400),
            (7,12,'DONE',NULL,60)
          ) AS input(id,operation_id,status,activity,elapsed);
        CREATE TEMP TABLE of_time_logs(of_operation_id int,pointage_id int,started_at timestamptz,ended_at timestamptz,duration_minutes integer);
        INSERT INTO of_time_logs VALUES
          (11,1,'2026-12-28T07:00Z','2026-12-28T07:00:08.425Z',0),
          (12,NULL,'2026-12-28T08:00Z','2026-12-28T08:05:26Z',5);
      `);
      const result=await db.query("SELECT op.id,"+OBSERVED_OPERATOR_SECONDS_SQL.replaceAll("public.","pg_temp.")+
        " AS observed FROM (VALUES(11),(12),(13)) op(id) ORDER BY op.id");
      expect(result.rows).toEqual([{id:11,observed:8.575},{id:12,observed:386},{id:13,observed:null}]);
    } finally {await db.query("ROLLBACK");await db.end();}
  });
});
