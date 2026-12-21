import type {RequestHandler} from "express"
import db from "../../../config/database"
import {parseUuidRouteParam} from "../../../utils/routeParams"
import {decision} from "../validators/client-plans"
import {planBalance,saveReview} from "../repository/client-plans.repository"

export const clientPlanReview:RequestHandler=async(req,res,next)=>{
  if(!req.user){res.sendStatus(401);return}
  const tx=await db.connect()
  try{
    const piece=parseUuidRouteParam(req.params,"id"),target=parseUuidRouteParam(req.params,"versionId")
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
    const result=req.method==="GET"?await planBalance(tx,piece,target):await saveReview(tx,piece,target,decision.parse(req.body),req.user.id)
    await tx.query("COMMIT")
    res.json(result)
  }catch(error){await tx.query("ROLLBACK");next(error)}finally{tx.release()}
}
