import { ApiError } from "../utils/apiError.js";

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return null; // null = present but invalid
  return n;
}

/**
 * Builds a normalized, trusted request context from headers set by the BFF /
 * calling service. Never trusts tenant/org values from the request body.
 * Does NOT itself reject missing tenant/org - see requireTenantScope for that,
 * since some routes (e.g. platform-level DLQ ops) are not tenant-owned.
 */
export function trustedScope(req, res, next) {
  const tenantIdRaw = req.get("X-Tenant-Id");
  const organizationIdRaw = req.get("X-Organization-Id");
  const userIdRaw = req.get("X-User-Id");
  const softwareId = req.get("X-Software-Id") || null;
  const sourceService = req.get("X-Source-Service") || null;

  const tenantId = parsePositiveInt(tenantIdRaw);
  const organizationId = parsePositiveInt(organizationIdRaw);
  const userId = parsePositiveInt(userIdRaw);

  if (tenantId === null) {
    return next(new ApiError(400, "INVALID_TENANT_SCOPE", "X-Tenant-Id must be a positive integer"));
  }
  if (organizationId === null) {
    return next(
      new ApiError(400, "INVALID_ORGANIZATION_SCOPE", "X-Organization-Id must be a positive integer")
    );
  }
  if (userId === null) {
    return next(new ApiError(400, "INVALID_USER_SCOPE", "X-User-Id must be a positive integer"));
  }

  req.context = Object.freeze({
    tenantId: tenantId ?? null,
    organizationId: organizationId ?? null,
    userId: userId ?? null,
    softwareId,
    requestId: req.requestId,
    sourceService,
    actorType: userId ? "USER" : "SERVICE"
  });

  next();
}

/** Enforces tenant/org presence for tenant-owned endpoints. */
export function requireTenantScope(req, res, next) {
  if (!req.context?.tenantId) {
    return next(new ApiError(400, "TENANT_REQUIRED", "X-Tenant-Id is required for this operation"));
  }
  if (!req.context?.organizationId) {
    return next(
      new ApiError(400, "ORGANIZATION_REQUIRED", "X-Organization-Id is required for this operation")
    );
  }
  next();
}
