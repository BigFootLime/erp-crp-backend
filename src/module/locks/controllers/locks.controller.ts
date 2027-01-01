import type { RequestHandler } from "express";
import { HttpError } from "../../../utils/httpError";
import { svcAcquireLock, svcHeartbeatLock, svcReleaseLock } from "../services/locks.service";
import { acquireLockBodySchema, lockEntityBodySchema, releaseLockBodySchema } from "../validators/locks.validators";

function requireUserId(req: Express.Request): number {
  const userId = typeof req.user?.id === "number" ? req.user.id : null;
  if (!userId) throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
  return userId;
}

// A delayed close must not undo the grant of a form reopened in the meantime.
function granted<T extends { id: string; lockedAt: string }>(lock: T) {
  return { lock: { ...lock, releaseVersion: lock.id + "/" + lock.lockedAt } };
}

function lockedResponse(lock: { lockedBy: { id: number; name: string }; lockedAt: string; expiresAt: string }) {
  return {
    code: "ENTITY_LOCKED",
    message: `En cours d'édition par ${lock.lockedBy.name}`,
    lock: {
      lockedBy: lock.lockedBy,
      lockedAt: lock.lockedAt,
      expiresAt: lock.expiresAt,
    },
  };
}

export const acquireLock: RequestHandler = async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = acquireLockBodySchema.parse(req.body);

    const r = await svcAcquireLock({
      entity_type: body.entity_type,
      entity_id: body.entity_id,
      user_id: userId,
      reason: body.reason ?? null,
    });

    if (!r.ok) {
      res.status(409).json(lockedResponse(r.lock));
      return;
    }

    res.status(200).json(granted(r.lock));
  } catch (e) {
    next(e);
  }
};

export const heartbeatLock: RequestHandler = async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = lockEntityBodySchema.parse(req.body);

    const r = await svcHeartbeatLock({
      entity_type: body.entity_type,
      entity_id: body.entity_id,
      user_id: userId,
    });

    if (!r.ok) {
      res.status(409).json(lockedResponse(r.lock));
      return;
    }

    res.status(200).json(granted(r.lock));
  } catch (e) {
    next(e);
  }
};

export const releaseLock: RequestHandler = async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = releaseLockBodySchema.parse(req.body);

    const r = await svcReleaseLock({
      entity_type: body.entity_type,
      entity_id: body.entity_id,
      user_id: userId,
      ...(body.expected_version && { expected_version: body.expected_version }),
    });

    if (!r.ok) {
      res.status(409).json(lockedResponse(r.lock));
      return;
    }

    res.status(200).json({ lock: null });
  } catch (e) {
    next(e);
  }
};
