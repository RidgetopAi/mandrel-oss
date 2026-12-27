/**
 * Session OpenAPI Schemas
 */

export const sessionSchemas = {
  SessionEntity: {
    allOf: [
      { $ref: '#/components/schemas/BaseEntity' },
      {
        type: 'object',
        properties: {
          display_id: { type: 'string', description: 'Human-readable session ID' },
          project_id: { type: 'string', format: 'uuid' },
          project_name: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          session_goal: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          started_at: { type: 'string', format: 'date-time' },
          ended_at: { type: 'string', format: 'date-time', nullable: true, description: 'Session end time - null means active' },
          duration_minutes: { type: 'string', description: 'Decimal string of duration in minutes' },
          last_activity_at: { type: 'string', format: 'date-time' },
          last_context_at: { type: 'string', format: 'date-time' },
          last_heartbeat_at: { type: 'string', format: 'date-time', nullable: true, description: 'Owner proof-of-life (session heartbeat); null = never heartbeated. Not content activity.' },
          last_explicit_heartbeat_at: { type: 'string', format: 'date-time', nullable: true, description: 'Latest EXPLICIT session heartbeat call (a daemon\'s promise). Connection-presence beats do not set it. null = never explicit; such a session is never LOST.' },
          expect_next_within_sec: { type: 'integer', nullable: true, description: 'Cadence declared by the latest explicit heartbeat (seconds until the next beat is due). LOST fires only after this + grace; null = declared nothing (plain lostAfterSec rule).' },
          creation_reason: { type: 'string', nullable: true, enum: ['explicit', 'automatic-write', 'reconnect', 'connect'], description: 'Why the session row exists. connect = minted when a client connected (MCP initialize with X-Actor-ID); null = not recorded' },
          liveness: { type: 'string', enum: ['live', 'quiet', 'lost', 'dormant', 'ended'], description: 'Derived by config/sessionLiveness.ts from heartbeat + activity' },
          status: { type: 'string', description: 'Session status indicator' },
          session_type: { type: 'string' },
          agent_type: { type: 'string', description: 'Type of AI agent' },
          ai_model: { type: 'string', description: 'AI model used' },
          actor: {
            type: 'string',
            nullable: true,
            description:
              'The stable principal that owns the session — the "who" dimension ' +
              '(operator, coordinator, builder-<id8>, tick, deploy-smoke, anonymous…). ' +
              'Null for pre-actor / header-less sessions. Attribution, not an authz boundary.'
          },
          actor_declared: {
            type: 'string',
            nullable: true,
            description:
              'The actor as the client declared it (original case, migration 119) — display/link only; ' +
              'identity is `actor`. Null = not recorded or identical to `actor`.'
          },
          lines_added: { type: 'integer' },
          lines_deleted: { type: 'integer' },
          lines_net: { type: 'integer' },
          files_modified_count: { type: 'integer' },
          // Counts are DERIVED from the child tables (contexts / tasks /
          // technical_decisions by session_id), never from the denormalized
          // sessions.*_created columns, which SessionRepo.finish() zeroed on every
          // session end. Each `*_created` field and its `*_count`
          // sibling carry the SAME derived value, so a client's defensive
          // `contexts_created ?? context_count` can never be poisoned twice.
          tasks_created: { type: 'integer', description: 'Derived from tasks.session_id (not the denormalized counter)' },
          task_count: { type: 'integer', description: 'Alias of tasks_created — same derived source' },
          tasks_updated: { type: 'integer', description: 'Counter column: an update leaves no per-session child row, so this one is not derivable' },
          tasks_completed: { type: 'integer', description: 'Derived from tasks.session_id WHERE status = completed' },
          task_completion_rate: { type: 'string', description: 'Decimal string percentage' },
          contexts_created: { type: 'integer', description: 'Derived from contexts.session_id (not the denormalized counter)' },
          context_count: { type: 'integer', description: 'Alias of contexts_created — same derived source' },
          decisions_created: { type: 'integer', description: 'Derived from technical_decisions.session_id. The sessions.decisions_created column has no runtime writer and is permanently 0' },
          decision_count: { type: 'integer', description: 'Alias of decisions_created — same derived source' },
          input_tokens: { type: 'string', description: 'Input tokens consumed' },
          output_tokens: { type: 'string', description: 'Output tokens generated' },
          total_tokens: { type: 'string', description: 'Total tokens (input + output)' },
          productivity_score: { type: 'string', description: 'Decimal productivity score 0-100' },
          activity_count: { type: 'integer' },
          metadata: { type: 'object', additionalProperties: true }
        }
      }
    ]
  },

  SessionStats: {
    type: 'object',
    properties: {
      total_sessions: { type: 'integer' },
      active_sessions: { type: 'integer' },
      sessions_last_24h: { type: 'integer' }
    }
  },

  SessionListResponse: {
    type: 'object',
    properties: {
      sessions: {
        type: 'array',
        items: { $ref: '#/components/schemas/SessionEntity' }
      },
      total: { type: 'integer' }
    },
    required: ['sessions', 'total']
  },

  SessionDetail: {
    allOf: [
      { $ref: '#/components/schemas/SessionEntity' },
      {
        type: 'object',
        properties: {
          contexts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                type: { type: 'string' },
                content: { type: 'string' },
                created_at: { type: 'string', format: 'date-time' },
                tags: {
                  type: 'array',
                  items: { type: 'string' }
                }
              }
            }
          },
          duration: { type: 'number' },
          metadata: {
            type: 'object',
            additionalProperties: true
          }
        }
      }
    ]
  },

  SessionDetailResponse: {
    type: 'object',
    properties: {
      session: { $ref: '#/components/schemas/SessionDetail' }
    },
    required: ['session']
  },

  SessionCurrentResponse: {
    type: 'object',
    properties: {
      session: {
        oneOf: [
          { $ref: '#/components/schemas/SessionDetail' },
          { type: 'null' }
        ]
      }
    },
    required: ['session']
  }
};
