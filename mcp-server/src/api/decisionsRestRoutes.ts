/**
 * THE DECISION INBOX — REST half.
 *
 * `GET /api/decisions?answerStatus=open` and `POST /api/decisions/:id/answer` / `/discuss`
 * mirror the `decision_search` / `decision_answer` / `decision_discuss` gateway actions
 * EXACTLY — this router runs requests through the SAME validator
 * (`validateToolArguments`) and the SAME pipeline (`routeExecutor`, with a 'rest' CallContext) the
 * MCP surfaces use, so there is no second copy of the filtering/validation/refusal logic to
 * drift from the tool actions. This file only translates between REST shape
 * (query string / path param / JSON body) and the tool-call shape, and between the
 * `McpResponse` envelope and a plain REST JSON body.
 *
 * MOUNTED with `bearerAuth()` in server/healthServer.ts — the SAME static-token guard the
 * `/api/v2/sessions` family uses (an earlier task / trust boundary). This surface
 * serves and mutates real decision data; it does not get to be born unauthenticated.
 */
import express, { Router, Request, Response } from 'express';
import { execute, refuseUnbuiltCall, type ExecuteContext } from '../routes/execute.js';
import { decisionsHandler } from '../handlers/decisions.js';
import { isFullUuid } from '../utils/idResolver.js';
import { buildTransportCall } from '../identity/buildTransportCall.js';
import { restTransportFacts, credentialKindOf } from '../identity/transportFacts.js';
import { CALL_CONTEXT_UNAVAILABLE_CODE, CALL_CONTEXT_UNAVAILABLE_STATUS } from '../config/callContextConfig.js';
import { PROJECT_BINDING_HEADER } from '../config/projectBindingConfig.js';
import { LOOP_ID_HEADER } from '../config/positionKeyConfig.js';
import { declaredConnectionIdOf } from '../config/sessionConfig.js';
import { tokenRoleOf, tokenPrincipalOf } from '../middleware/bearerAuth.js';
import { validateToolArguments } from '../middleware/validation.js';
import { deriveActor } from '../config/actorRegistry.js';
import type { McpResponse } from '../utils/mcpFormatter.js';
import { logger } from '../utils/logger.js';

/** Mirrors the same header name healthServer.ts / remoteMcpTransport.ts read (no new header). */
const ACTOR_ID_HEADER = 'x-actor-id';

function actorFor(req: Request): string | undefined {
  return deriveActor(undefined, req.header(ACTOR_ID_HEADER));
}

/**
 * The RouteContext for one REST call, built exactly as the flat surface builds its own: a
 * CallContext with entry 'rest', `identified` = the request DECLARED an X-Connection-ID, and
 * `connectionId` = that declared id when present and ABSENT otherwise (so a header-less read
 * resolves its project as it always did, and the identity guards see the call as unidentified).
 */
async function contextFor(req: Request, toolName: string, args: Record<string, unknown>): Promise<ExecuteContext | undefined> {
  const actor = actorFor(req);
  const declaredConnectionId = declaredConnectionIdOf(req.header('X-Connection-ID'));
  const identified = declaredConnectionId !== undefined;
  const call = await buildTransportCall('rest', () => restTransportFacts(req, actor), credentialKindOf(req), { toolName, args, identified });
  if (call === undefined) return undefined;
  return {
    actor,
    identified,
    connectionId: declaredConnectionId,
    declaredConnectionId,
    projectBinding: req.header(PROJECT_BINDING_HEADER),
    loopId: req.header(LOOP_ID_HEADER),
    tokenRole: tokenRoleOf(req),
    tokenPrincipal: tokenPrincipalOf(req),
    call,
  };
}

/**
 * A FULL uuid resolves cross-project, so a caller of the REST route never needs to name a
 * project for it. The identity guards, though, require a write to NAME one — so when the body
 * names none, the decision row's own project is passed (the row the id already designates).
 * A short id is passed through unchanged: it needs a project, and a caller that has none is
 * refused by the guard instead of guessing through a shared slot.
 */
async function projectIdForWrite(decisionId: string, bodyProjectId: unknown): Promise<unknown> {
  if (bodyProjectId !== undefined && bodyProjectId !== null && bodyProjectId !== '') return bodyProjectId;
  if (!isFullUuid(decisionId)) return bodyProjectId;
  const row = await decisionsHandler.getDecisionById(decisionId);
  return row?.projectId ?? bodyProjectId;
}

/** Flatten an McpResponse's `content` blocks into one string, for the REST `message` field. */
function textOf(resp: McpResponse): string {
  return resp.content?.map((c) => c.text).filter(Boolean).join('\n') ?? '';
}

/**
 * The HTTP status for a refused tool-action result. This surface does not plug into the
 * `/mcp` transport's full JSON-RPC-code classification (mcpErrorStatus.ts) — that table
 * exists ONE level up, above tool dispatch, for errors an in-process REST call never
 * produces (auth/session/binding gates all sit in front of this router already, at the
 * mount). What CAN reach here are the typed decision-inbox refusals, always a CLIENT
 * fault, so this is a small, closed, REST-local mapping keyed on their `.code`.
 */
function statusForCode(code: string | undefined): number {
  switch (code) {
    case 'DECISION_ALREADY_DECIDED':
      return 409; // Conflict — the state this call assumed no longer holds.
    case 'DECISION_UNKNOWN_OPTION':
    case 'DECISION_OPEN_INVALID':
      return 400; // Bad Request — the payload itself is malformed.
    case CALL_CONTEXT_UNAVAILABLE_CODE:
      return CALL_CONTEXT_UNAVAILABLE_STATUS; // the caller's identity could not be established; nothing ran.
    default:
      return 400;
  }
}

function sendToolResult(res: Response, resp: McpResponse): void {
  if (resp.isError) {
    const code = (resp.structuredContent as { code?: string } | undefined)?.code;
    res.status(resp.transportStatus ?? statusForCode(code)).json({
      ok: false,
      error: code ?? 'error',
      message: textOf(resp),
      ...(resp.structuredContent ?? {}),
    });
    return;
  }
  res.status(200).json({ ok: true, message: textOf(resp), ...(resp.structuredContent ?? {}) });
}

export function createDecisionsRestRouter(): Router {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use((req, _res, next) => {
    logger.debug(`Decisions REST API: ${req.method} ${req.path}`);
    next();
  });

  /**
   * GET /api/decisions — decision_search over REST. `?answerStatus=open` is THE INBOX read:
   * every decision waiting on a human. Any decision_search query param is accepted here
   * (query, decisionType, status, outcomeStatus, implementationStatus, answerStatus,
   * impactLevel, component, tags, limit, offset, sortDirection, projectId, includeArchived,
   * includeOutcome) — validated by the SAME zod schema decision_search uses, so a malformed
   * filter is rejected identically on both surfaces.
   */
  router.get('/', async (req: Request, res: Response) => {
    try {
      const rawTags = req.query.tags;
      const args = validateToolArguments('decision_search', {
        query: req.query.query,
        decisionType: req.query.decisionType,
        status: req.query.status,
        outcomeStatus: req.query.outcomeStatus,
        implementationStatus: req.query.implementationStatus,
        answerStatus: req.query.answerStatus,
        impactLevel: req.query.impactLevel,
        component: req.query.component,
        tags: typeof rawTags === 'string' ? rawTags.split(',').filter(Boolean) : rawTags,
        limit: req.query.limit,
        offset: req.query.offset,
        sortDirection: req.query.sortDirection,
        includeOutcome: req.query.includeOutcome,
        includeArchived: req.query.includeArchived,
        projectId: req.query.projectId,
      });
      const ctx = await contextFor(req, 'decision_search', args);
      const resp = ctx ? await execute('decision_search', args, ctx) : refuseUnbuiltCall('decision_search');
      if (resp.isError) {
        sendToolResult(res, resp);
        return;
      }
      // decision_search's McpResponse carries its machine channel on `data`, not
      // `structuredContent` (see routes/decisions.routes.ts handleSearch) — the REST body is
      // that payload directly (results + total/page/limit/returned/offset/hasMore), the same
      // shape the UI renders from the tool action.
      res.status(200).json({ ok: true, ...((resp as { data?: Record<string, unknown> }).data ?? {}) });
    } catch (error) {
      res.status(400).json({ ok: false, error: 'validation_error', message: (error as Error).message });
    }
  });

  /**
   * POST /api/decisions/:id/answer — decision_answer over REST. Body: { option, note? }.
   */
  router.post('/:id/answer', async (req: Request, res: Response) => {
    try {
      const args = validateToolArguments('decision_answer', {
        decisionId: req.params.id,
        option: req.body?.option,
        note: req.body?.note,
        projectId: await projectIdForWrite(String(req.params.id), req.body?.projectId),
      });
      const ctx = await contextFor(req, 'decision_answer', args);
      const resp = ctx ? await execute('decision_answer', args, ctx) : refuseUnbuiltCall('decision_answer');
      sendToolResult(res, resp);
    } catch (error) {
      res.status(400).json({ ok: false, error: 'validation_error', message: (error as Error).message });
    }
  });

  /**
   * POST /api/decisions/:id/discuss — decision_discuss over REST. Body: { note? }.
   */
  router.post('/:id/discuss', async (req: Request, res: Response) => {
    try {
      const args = validateToolArguments('decision_discuss', {
        decisionId: req.params.id,
        note: req.body?.note,
        projectId: await projectIdForWrite(String(req.params.id), req.body?.projectId),
      });
      const ctx = await contextFor(req, 'decision_discuss', args);
      const resp = ctx ? await execute('decision_discuss', args, ctx) : refuseUnbuiltCall('decision_discuss');
      sendToolResult(res, resp);
    } catch (error) {
      res.status(400).json({ ok: false, error: 'validation_error', message: (error as Error).message });
    }
  });

  return router;
}

export default createDecisionsRestRouter;
