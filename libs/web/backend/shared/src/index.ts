export { AuthHttpError } from './lib/http/auth-http-error';
export { createApiDocument, defineRoute, registerRoute, routes, validateRequest } from './lib/http/contracts';
export type {
  RequestSchema,
  RequestSchemas,
  RouteContract,
  RouteRegistration,
  ValidationErrors,
} from './lib/http/contracts';
export { HttpError } from './lib/http/http-error';
export type { HttpErrorBody } from './lib/http/http-error';
export { httpErrorHandler } from './lib/http/http-error-handler';
export { securityHeaders } from './lib/http/security-headers';
export { currentObservability, initializeObservability } from './lib/observability/lib/observability';
export type { Observability, ObservabilityOptions } from './lib/observability/lib/observability';
export {
  httpConnectionDrainer,
  httpObservability,
  markHttpOperation,
  operationalErrorHandler,
  setHttpOperation,
} from './lib/observability/middleware/http';
export { browserAssets } from './lib/observability/browser/assets';
export type { BrowserAssets } from './lib/observability/browser/assets';
export { createBrowserTelemetry } from './lib/observability/browser/intake';
export { proxyConfiguration } from './lib/http/proxy-configuration';
export { validProductionVaultOrigins } from './lib/http/vault-origins';
export { createVisitAnalytics, type VisitAnalytics } from './lib/analytics/visits';
export {
  featureForOperation,
  httpOperationFor,
  isHttpOperation,
  isPublicPageOperation,
  type HttpOperation,
} from './lib/observability/lib/http-operations';
