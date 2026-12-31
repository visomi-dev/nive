import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { json, Router, type RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type * as AuthRouter from '../src/auth/router';
import type { AuthRuntime } from '../src/auth/runtime';
import { householdContracts } from '../src/household/contracts';

vi.mock('../src/auth/router', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthRouter>();

  return { ...actual, createAuthRouter: () => Router(), localAgentRouter: () => Router() };
});

vi.mock('../src/auth/passkeys/router', () => ({ createVaultPasskeyRouter: () => Router() }));

const operationNames: Record<string, string> = {
  household_participants: 'household.participants.list',
  household_directory: 'household.directory.read',
  household_self: 'household.self.read',
  household_invite_create: 'household.invite.create',
  household_invite_revoke: 'household.invite.revoke',
  household_enrollment: 'household.enrollment',
  household_enrollment_review: 'household.enrollment.review',
  household_enrollment_origin: 'household.enrollment.origin',
  household_enrollment_code: 'household.enrollment.relay',
  household_enrollment_approve: 'household.enrollment.approve',
  household_member_role: 'household.member.role.update',
  household_member_removal_review: 'household.member.removal.review',
  household_member_remove: 'household.member.remove',
};

it('exports only reviewed span attributes for all Household routes and their controlled outcomes', async () => {
  const sensitive = {
    householdId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    invitationId: '33333333-3333-4333-8333-333333333333',
    memberId: '44444444-4444-4444-8444-444444444444',
    userId: '55555555-5555-4555-8555-555555555555',
    idHash: 'a'.repeat(64),
    name: 'Synthetic private household label',
    role: 'co-admin',
    code: 'SYNTHETIC-ENROLLMENT-CODE',
    error: 'Synthetic private storage error',
  };
  const spans = new InMemorySpanExporter();
  const telemetry = initializeObservability({
    service: 'web-api',
    version: '0.0.1',
    environment: 'test',
    destination: { write: () => undefined },
    spanExporter: spans,
  });
  // Drive outcomes after the real app has matched its routes, without a database or an auth flow.
  const finish: RequestHandler = (request, response, next) => {
    switch (request.query['fixture']) {
      case 'success':
        response.status(204).end();
        break;
      case 'error':
        next(new Error(sensitive.error));
        break;
      case 'cancelled':
        response.destroy();
        break;
      default:
        response.status(403).json({ error: 'permission_denied' });
    }
  };
  const auth = {
    middleware: [json(), finish],
    config: {},
    controllers: { passkeys: {} },
    database: {},
    requireInitialized: () => undefined,
    requireVerifiedSession: () => undefined,
  } as unknown as AuthRuntime;
  const server = createServer(createApp({ auth, observability: telemetry }));

  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path = (template: string) =>
      `${origin}/vault${template
        .replace(':tenantId', sensitive.householdId)
        .replace(':scopeId', sensitive.scopeId)
        .replace(':id', template.includes('/members/') ? sensitive.memberId : sensitive.invitationId)}`;
    const contracts = Object.values(householdContracts);

    expect(contracts.map(({ operationId }) => operationId).sort()).toEqual(Object.keys(operationNames).sort());

    for (const { method, path: template } of contracts) {
      const response = await fetch(`${path(template)}?user=${sensitive.userId}&hash=${sensitive.idHash}`, {
        method: method.toUpperCase(),
        headers: { 'content-type': 'application/json', 'user-agent': 'Synthetic device', 'cf-ipcountry': 'MX' },
        ...(method === 'get' ? {} : { body: JSON.stringify(sensitive) }),
      });

      expect(response.status).toBe(403);

      await response.body?.cancel();
    }

    const invite = path(householdContracts.invite.path);
    const input = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sensitive) };
    const success = await fetch(`${invite}?fixture=success`, input);
    const error = await fetch(`${invite}?fixture=error`, input);

    expect(success.status).toBe(204);
    expect(error.status).toBe(500);

    await error.body?.cancel();

    await expect(fetch(`${invite}?fixture=cancelled`, input)).rejects.toThrow();

    const expected = [
      ...contracts.map(({ operationId }) => ({
        operation: operationNames[operationId],
        outcome: 'rejected',
        status: 403,
      })),
      { operation: 'household.invite.create', outcome: 'success', status: 204 },
      { operation: 'household.invite.create', outcome: 'error', status: 500 },
      { operation: 'household.invite.create', outcome: 'cancelled', status: 200 },
    ].map(({ operation, outcome, status }) => ({
      name: 'http.request',
      events: [],
      attributes: {
        operation,
        feature: 'household',
        outcome,
        'error.category': { 403: 'forbidden', 204: 'none', 500: 'internal', 200: 'cancelled' }[
          status as 403 | 204 | 500 | 200
        ],
        'http.response.status_code': status,
      },
    }));
    const exported = spans.getFinishedSpans();

    expect(exported.map(({ name, events, attributes }) => ({ name, events, attributes }))).toEqual(expected);
    expect(exported.every(({ status }) => !status.message)).toBe(true);
  } finally {
    server.closeAllConnections();

    await new Promise<void>((resolve) => server.close(() => resolve()));

    await telemetry.shutdown();
  }
});
