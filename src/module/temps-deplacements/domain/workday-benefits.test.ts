import { describe, expect, it } from "vitest";
import { dayProposal } from "./day-correction";
import { dayBenefits, noteSchema, profileSchema, recordedProfile, type WorkDefaults } from "./workday-benefits";

const settings: WorkDefaults = {travel_mode:"PERSONAL",meal_vouchers:true,effective_on:"2026-12-01",
  version:"e0f1086b-6986-4c63-b1d7-d9d2dd2e6561"};
const site = dayBenefits(settings,420,undefined,[{start:"08:00",end:"15:00"}]).choices;
const input = {date:"2026-12-10",ranges:[],event_ids:[],previous_id:null,choices:site};

describe("trajets et repas",()=>{
  it.each([["PERSONAL",1],["COMPANY",0],["CARPOOL",0],["BIKE",1],["PUBLIC",1],["NONE",0]] as const)(
    "%s donne %i trajet par jour sur place",(travel,trips)=>{
      expect(dayBenefits(settings,420,{...site,travel})).toMatchObject({trips,tickets:1});
    });
  it("distingue journées mixtes, télétravail, cours et férié travaillé",()=>{
    for (const kind of ["REMOTE","CLASS","HOLIDAY_WORK"] as const) {
      expect(dayBenefits(settings,420,{...site,afternoon:kind})).toMatchObject({trips:1,tickets:1,split:true});
      expect(dayBenefits(settings,420,{...site,morning:kind,afternoon:kind})).toMatchObject({trips:0,tickets:1});
    }
  });
  it("crédite uniquement les périodes fermées et applique le profil avant la demande manuelle",()=>{
    const morning = [{start:"08:00",end:"12:00"}];
    const afternoon = [{start:"13:00",end:"16:00"}];
    expect(dayBenefits(settings,240,undefined,morning)).toMatchObject({
      trips:1,tickets:0,choices:{morning:"SITE",afternoon:"OFF"}});
    expect(dayBenefits(settings,180,undefined,afternoon)).toMatchObject({
      trips:1,tickets:0,choices:{morning:"OFF",afternoon:"SITE"}});
    expect(dayBenefits(settings,420,undefined,[...morning,...afternoon])).toMatchObject({trips:1,tickets:1});
    const mixed = {...site,morning:"REMOTE" as const};
    expect(dayBenefits(settings,240,mixed,morning)).toMatchObject({trips:0,tickets:0});
    expect(dayBenefits(settings,180,mixed,afternoon)).toMatchObject({trips:1,tickets:0});
    expect(dayBenefits(settings,180,{...site,afternoon:"REMOTE"},afternoon).trips).toBe(0);
    expect(dayBenefits(settings,240,{...mixed,trip_override:1},morning)).toMatchObject({trips:1,tickets:0});
    const forced = {...site,ticket_override:1 as const};
    expect(dayBenefits(settings,240,forced,morning).tickets).toBe(0);
    expect(dayBenefits(settings,0,forced,[]).tickets).toBe(0);
    expect(dayBenefits(settings,420,{...forced,meal_paid:true}).tickets).toBe(0);
    expect(dayBenefits({...settings,meal_vouchers:false},420,forced).tickets).toBe(0);
  });
  it("ne crédite pas automatiquement les repas pris en charge ou les demi-journées",()=>{
    expect(dayBenefits(settings,210,{...site,afternoon:"ABSENT"})).toMatchObject({trips:1,tickets:0});
    expect(dayBenefits(settings,420,{...site,meal_paid:true}).tickets).toBe(0);
    expect(dayBenefits({...settings,meal_vouchers:false},420).tickets).toBe(0);
    expect(dayBenefits(settings,0)).toMatchObject({trips:0,tickets:0});
  });
  it("limite une exception au jour demandé et conserve les valeurs du profil figé",()=>{
    const changed = dayBenefits(settings,420,{...site,travel:"COMPANY",trip_override:1,ticket_override:0});
    expect(changed).toMatchObject({trips:1,tickets:0});
    const profile = recordedProfile(changed,"2026-12-10");
    expect(dayBenefits(profile,420,undefined,[{start:'08:00',end:'15:00'}])).toMatchObject({mode:"PERSONAL",trips:1,tickets:1});
    expect(dayBenefits(null,420)).toMatchObject({eligible:null,mode:null,trips:0,tickets:0});
  });
  it("refuse les incohérences, un nombre libre de trajets ou une note dans le dossier transmis",()=>{
    const off = {...site,morning:"PAID_LEAVE",afternoon:"HOLIDAY"};
    expect(dayProposal.safeParse(input).success).toBe(false);
    expect(dayProposal.safeParse({...input,choices:off,rectify:true}).success).toBe(true);
    expect(dayProposal.safeParse({...input,choices:off,ranges:[{start:"07:00",end:"10:00"}]}).success).toBe(false);
    expect(dayProposal.safeParse({...input,choices:{...off,trip_override:12}}).success).toBe(false);
    expect(dayProposal.safeParse({...input,choices:off,note:"privé"}).success).toBe(false);
    expect(noteSchema.safeParse({date:input.date,expected_version:null,note:"privé",author_id:17}).success).toBe(false);
    expect(profileSchema.safeParse({...settings,expected_version:null,effective_on:"2026-02-29"}).success).toBe(false);
  });
});
