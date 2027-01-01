import { describe, expect, it } from "vitest";
import { closedRanges, rangeTotals, snapshotMatches, type DayProposal } from "./day-correction";
import { createAdjustmentSchema } from "../validators/temps-deplacements.validators";
import type { HrTimeEvent } from "../types/temps-deplacements.types";

const id = "83784041-f8f8-4656-9492-797831ba4850";
const proposal: DayProposal = {
  date:"2026-12-30",previous_id:null,event_ids:[id],
  ranges:[{start:"08:00",end:"12:00"},{start:"13:00",end:"16:30"}],
};
const request = {target_id:id,target_type:"DAY",reason:"Départ oublié",daily:proposal};
const event = (type:HrTimeEvent["event_type"],time:string):HrTimeEvent => ({
  id, employee_id:"e", device_id:null, source:"WEB", event_type:type, event_time:"2026-12-30T"+time+":00Z",created_at:"",
});

describe("Correction des horaires d’une journée", () => {
  it("compte les minutes et la pause sans arrondir les heures", () => {
    expect(rangeTotals(proposal.ranges)).toEqual({work:450, pause:60});
    expect(rangeTotals([{start:"07:52",end:"14:57"}]).work).toBe(425);
    expect(createAdjustmentSchema.safeParse(request).success).toBe(true);
  });
  it("compte la durée écoulée aux deux changements d’heure et jusqu’à minuit", () => {
    const shift = [{ start:"01:10", end:"04:10" }];
    expect(rangeTotals(shift, "2026-03-29")).toEqual({work:120, pause:0});
    expect(rangeTotals(shift, "2026-10-25")).toEqual({work:240, pause:0});
    expect(rangeTotals([{ start:"23:40", end:"24:00" }], "2026-12-31").work).toBe(20);
    const across = [{start:"02:45", start_occurrence:"FIRST" as const, end:"02:15", end_occurrence:"SECOND" as const}];
    expect(rangeTotals(across, "2026-10-25").work).toBe(30);
    const accepts = (date:string, ranges: unknown) =>
      createAdjustmentSchema.safeParse({...request,daily:{...proposal,date,ranges}}).success;
    expect(accepts("2026-10-25", across)).toBe(true);
    expect(accepts("2026-10-25", [{start:"02:15",end:"03:10"}])).toBe(false);
    expect(accepts("2026-03-29", [{start:"02:15",end:"03:10"}])).toBe(false);
    expect(accepts("2026-12-31", [{start:"23:40",end:"24:00"}])).toBe(true);
    expect(accepts("2026-12-31", [{start:"14:00",start_occurrence:"FIRST",end:"16:00"}])).toBe(false);
  });
  it("compare les pointages bruts, hors événements de mission", () => {
    expect(snapshotMatches(proposal,[event("IN","07:15"),event("MISSION_START","09:00")])).toBe(true);
    expect(snapshotMatches(proposal,[event("IN","07:15"),event("OUT","12:00")])).toBe(false);
    expect(closedRanges([event("IN","07:15"),event("BREAK_START","11:00"),event("BREAK_END","12:00"),event("OUT","15:00")]))
      .toEqual([{start:"08:15",end:"12:00"},{start:"13:00",end:"16:00"}]);
  });
  it.each([["08:00","07:59"],["24:00","25:00"],["12:00","12:00"],["11:59","14:00"]])(
    "rejette la seconde plage %s à %s", (start,end) => {
      expect(createAdjustmentSchema.safeParse({...request, daily:{...proposal,ranges:[proposal.ranges[0],{start,end}]}}).success).toBe(false);
    });
  it("réserve la preuve au serveur et exclut une cible tierce du formulaire", () => {
    for(const input of [{target_type:"EVENT"},{employee_id:id},{new_value:{}},{reason:" "},
      {daily:undefined,new_value:{format:"CERP_DAY_RANGES_V1"}}]){
      expect(createAdjustmentSchema.safeParse({...request,...input}).success).toBe(false);
    }
  });
});
