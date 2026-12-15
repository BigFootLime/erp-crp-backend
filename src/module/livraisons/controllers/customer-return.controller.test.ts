import type { Request, Response } from "express";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { runWithAccountModuleAccess } from "../../access-control/context/account-module-access.context";
import { customerReturnRights, postCustomerReturn, getCreditDeliveryLinks, getCustomerReturns } from "./customer-return.controller";

const mocks = vi.hoisted(() => ({ profile: vi.fn(), post:vi.fn(), links:vi.fn(), read:vi.fn() }));
vi.mock("../../access-control/services/access-control.service", () => ({ resolveAccessProfile:mocks.profile }));
vi.mock("../repository/customer-return.repository", () => ({ receiveCustomerReturn:mocks.post }));
vi.mock("../repository/customer-return-read.repository", () => ({ creditDeliveryLinks:mocks.links, readCustomerReturns:mocks.read }));

const id="6ed65801-1654-48da-8d75-f81c2f0f3f17";
const req={user:{id:7,role:"stock"},params:{id},body:{allocation_id:id,quantity:1,reason:"Retour"},
  get:(key:string)=>key==="Idempotency-Key"?id:undefined} as unknown as Request;
const res={setHeader:vi.fn(),status:vi.fn().mockReturnThis(),json:vi.fn()} as unknown as Response;
const next=vi.fn();

describe("Autorisations croisées retour BL",()=>{
  beforeEach(()=>vi.clearAllMocks());
  it("respecte aussi les exclusions de la société, même pour un superadministrateur",async()=>{
    mocks.profile.mockResolvedValue({is_superadmin:true});
    const scoped=(module_keys:string[])=>({...req,businessCompanyAccess:{context:{module_keys}}} as unknown as Request);
    await expect(customerReturnRights(scoped(["stock"]))).resolves.toEqual({delivery:false,receive:false});
    await expect(customerReturnRights(scoped(["livraisons"]))).resolves.toEqual({delivery:true,receive:false});
    await expect(customerReturnRights(scoped(["livraisons","stock"]))).resolves.toEqual({delivery:true,receive:true});
  });
  it("n’emprunte pas les droits de la facture ou du BL pour le stock",async()=>{
    mocks.profile.mockResolvedValue(null);
    const office={...req,user:{id:7,role:"secretaire"}} as unknown as Request;
    let pending!:ReturnType<typeof customerReturnRights>;
    runWithAccountModuleAccess({userId:7,moduleKey:"livraisons"},()=>{pending=customerReturnRights(office);});
    await expect(pending).resolves.toEqual({delivery:true,receive:false});
  });
  it("un refus explicite de stock interdit le POST et la lecture masque le bouton",async()=>{
    mocks.profile.mockResolvedValue({modules:[{module_key:"livraisons",allowed:true},{module_key:"stock",allowed:false}]});
    await getCustomerReturns(req,res,next);
    expect(mocks.read).toHaveBeenCalledWith(id,false);
    await postCustomerReturn(req,res,next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({status:403}));
    expect(mocks.post).not.toHaveBeenCalled();
  });
  it("n’expose aucun BL aux profils sans livraison",async()=>{
    mocks.profile.mockResolvedValue({modules:[{module_key:"stock",allowed:true}]});
    await getCreditDeliveryLinks({...req,params:{id:"13"}} as unknown as Request,res,next);
    expect(mocks.links).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({items:[]});
  });
  it("transmet la clé, distingue création et répétition",async()=>{
    mocks.profile.mockResolvedValue({is_superadmin:true});
    mocks.post.mockResolvedValueOnce({replayed:false}).mockResolvedValueOnce({replayed:true});
    await postCustomerReturn(req,res,next);
    await postCustomerReturn(req,res,next);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.post).toHaveBeenCalledWith({...req.body,delivery_id:id,key:id},expect.objectContaining({user_id:7}));
    expect(res.status).toHaveBeenNthCalledWith(1,201);
    expect(res.status).toHaveBeenNthCalledWith(2,200);
  });
});
