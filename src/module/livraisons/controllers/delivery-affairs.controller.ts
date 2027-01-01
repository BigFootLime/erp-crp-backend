import type { RequestHandler } from "express";
import { deliveryAffairsQuerySchema, deliveryCustomersQuerySchema } from "../validators/delivery-affairs.validators";
import { svcDeliveryCustomers, svcListDeliveryAffairs } from "../services/delivery-affairs.service";
export const deliveryCustomers: RequestHandler = async (req, res, next) => {
    try {
        res.setHeader("Cache-Control", "private, no-store, max-age=0");
        res.json(await svcDeliveryCustomers(deliveryCustomersQuerySchema.parse(req.query)));
    } catch (error) {
        next(error);
    }
};
export const listDeliveryAffairs: RequestHandler = async (req, res, next) => {
    try {
        res.setHeader("Cache-Control", "private, no-store, max-age=0");
        res.json(await svcListDeliveryAffairs(deliveryAffairsQuerySchema.parse(req.query)));
    }
    catch (error) {
        next(error);
    }
};
