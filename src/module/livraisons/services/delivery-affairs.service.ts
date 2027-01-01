import { repoDeliveryCustomers, repoListDeliveryAffairs } from "../repository/delivery-affairs.repository";
import type { DeliveryAffairsQuery, DeliveryCustomersQuery } from "../validators/delivery-affairs.validators";
export const svcListDeliveryAffairs = (query: DeliveryAffairsQuery) => repoListDeliveryAffairs(query);
export const svcDeliveryCustomers = (query: DeliveryCustomersQuery) => repoDeliveryCustomers(query);
