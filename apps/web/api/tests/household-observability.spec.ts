import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { runtimeHouseholdInvitesRoute } from '@nive/household/access';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { json, Router, type RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type * as AuthRouter from '../src/auth/router';
import type { AuthRuntime } from '../src/auth/runtime';
import { householdContracts } from '../src/household/contracts';
import { runtimeHouseholdInvitesContract } from '../src/household/runtime-invites';

vi.mock('../src/auth/router', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthRouter>();

  return { ...actual, createAuthRouter: () => Router(), localAgentRouter: () => Router() };
});

vi.mock('../src/auth/passkeys/router', () => ({ createVaultPasskeyRouter: () => Router() }));

const operationNames: Record<string, string> = {
  household_participants: 'household.participants.list',
  household_directory: 'household.directory.read',
  household_self: 'household.self.read',
  household_runtime_invites: 'household.invite.runtime',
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
    email: 'invitee@example.test',
    secret: 'A'.repeat(43),
    link: 'https://example.test/app/en/household/invite#secret=synthetic',
  };
  const spans = new InMemorySpanExporter();
  const logs: string[] = [];
  const telemetry = initializeObservability({
    service: 'web-api',
    version: '0.0.1',
    environment: 'test',
    destination: {
      write: (line) => {
        logs.push(line);
      },
    },
    spanExporter: spans,
  });
  // Drive outcomes after the real app has matched its routes, without a database or an auth flow.
  const finish: RequestHandler = (request, response, next) => {
    if (request.path === '/openapi.json') {
      next();

      return;
    }

    switch (request.query['fixture']) {
      case 'success':
        response.status(204).end();
        break;
      case 'runtime-create':
        response.json({ version: 1, action: 'create', id: sensitive.invitationId, secret: sensitive.secret });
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
    const doc = await fetch(`${origin}/openapi.json`);
    const document: { paths: Record<string, unknown> } = await doc.json();
    const documentedPath = `/vault${runtimeHouseholdInvitesRoute.replaceAll(/:([a-zA-Z]+)/g, '{$1}')}`;

    expect(document.paths[documentedPath]).toMatchObject({
      post: { operationId: 'household_runtime_invites', security: expect.any(Array), requestBody: expect.any(Object) },
    });

    spans.reset();

    const contracts = [...Object.values(householdContracts), runtimeHouseholdInvitesContract];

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

    const runtime = path(runtimeHouseholdInvitesContract.path);
    const created = await fetch(`${runtime}?fixture=runtime-create`, input);

    await expect(created.json()).resolves.toMatchObject({ id: sensitive.invitationId, secret: sensitive.secret });

    await expect(fetch(`${invite}?fixture=cancelled`, input)).rejects.toThrow();

    const expected = [
      ...contracts.map(({ operationId }) => ({
        operation: operationNames[operationId],
        outcome: 'rejected',
        status: 403,
      })),
      { operation: 'household.invite.create', outcome: 'success', status: 204 },
      { operation: 'household.invite.create', outcome: 'error', status: 500 },
      { operation: 'household.invite.runtime', outcome: 'success', status: 200 },
      { operation: 'household.invite.create', outcome: 'cancelled', status: 200 },
    ].map(({ operation, outcome, status }) => ({
      name: 'http.request',
      events: [],
      attributes: {
        operation,
        feature: 'household',
        outcome,
        'error.category':
          outcome === 'cancelled'
            ? 'cancelled'
            : { 403: 'forbidden', 204: 'none', 500: 'internal', 200: 'none' }[status as 403 | 204 | 500 | 200],
        'http.response.status_code': status,
      },
    }));
    const exported = spans.getFinishedSpans();

    expect(exported.map(({ name, events, attributes }) => ({ name, events, attributes }))).toEqual(expected);
    expect(exported.every(({ status }) => !status.message)).toBe(true);

    for (const value of Object.values(sensitive)) {
      expect(logs.join('')).not.toContain(value);
    }
  } finally {
    server.closeAllConnections();

    await new Promise<void>((resolve) => server.close(() => resolve()));

    await telemetry.shutdown();
  }
});
