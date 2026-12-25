import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuditListFilters, AuditLog } from '../audit.js'
import type { ConcurrencyGate } from '../limits/gate.js'
import { withGate } from '../limits/http.js'

export interface AdminAuditRouteDeps {
  audit: AuditLog
  /** 全链复算是重活：并发闸门满员时返回 503 + Retry-After。 */
  verifyGate?: ConcurrencyGate
}

/** Default page size when the caller does not ask for one. */
const DEFAULT_LIMIT = 50

/** Largest page the route will ever return. */
const MAX_LIMIT = 500

/** Strict `YYYY-MM-DD`, interpreted as a UTC day (legacy behaviour). */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * ISO-8601 instant with an explicit zone: `Z` or a `±HH:mm` offset. Used by
 * clients that send their local day boundaries exactly; without the required
 * zone a value would be ambiguous, so partial or zone-less timestamps are
 * rejected rather than guessed at.
 */
const ISO_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

/** Positive integer without sign, decimal point or leading zeros. */
const ACTOR_ID_PATTERN = /^[1-9]\d*$/

/** Reads a query parameter as an integer, accepting numeric strings only. */
function queryInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

/** Parses `limit` into 1..500, defaulting to {@link DEFAULT_LIMIT}. */
function parseLimit(request: FastifyRequest): number {
  const query = request.query as { limit?: unknown } | undefined
  const parsed = queryInteger(query?.limit)
  if (parsed === undefined) return DEFAULT_LIMIT
  return Math.min(Math.max(parsed, 1), MAX_LIMIT)
}

/** Parses `offset` into a non-negative integer, defaulting to 0. */
function parseOffset(request: FastifyRequest): number {
  const query = request.query as { offset?: unknown } | undefined
  const parsed = queryInteger(query?.offset)
  if (parsed === undefined) return 0
  return Math.max(parsed, 0)
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * True when `value` is a real calendar date in strict `YYYY-MM-DD` form.
 * Rejects both malformed strings and dates that JavaScript would silently
 * roll over (e.g. 2026-02-30 → 2026-03-02), by requiring an exact round trip.
 */
function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false
  const timestamp = Date.parse(`${value}T00:00:00.000Z`)
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
  )
}

/** Parses `kind`: when present it must be a single non-empty string. */
function parseKind(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  // Repeated query parameters arrive as arrays; those are ambiguous, not valid.
  if (typeof raw !== 'string' || raw === '') return { ok: false, error: 'invalid_kind' }
  return { ok: true, value: raw }
}

/** Parses `actor`: `system` (no actor) or a positive safe integer id. */
function parseActor(raw: unknown): ParseResult<number | null | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (raw === 'system') return { ok: true, value: null }
  if (typeof raw === 'string' && ACTOR_ID_PATTERN.test(raw)) {
    const id = Number(raw)
    if (Number.isSafeInteger(id)) return { ok: true, value: id }
  }
  return { ok: false, error: 'invalid_actor' }
}

/** A parsed date bound: a legacy UTC day, or an already-normalized instant. */
type DateBound = { kind: 'day'; value: string } | { kind: 'instant'; value: string }

/**
 * Parses a date filter in either accepted form:
 *
 * - `YYYY-MM-DD` — a UTC day, matching the legacy behaviour; the caller turns
 *   it into a start-of-day or end-of-day instant.
 * - a full ISO-8601 instant with an explicit `Z`/`±HH:mm` zone, normalized to
 *   `Date#toISOString()` and used as-is (no day expansion).
 *
 * Anything else, including calendar-invalid date-only values, invalid instants
 * and zone-less timestamps, reports `errorCode`.
 */
function parseDate(raw: unknown, errorCode: string): ParseResult<DateBound | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (typeof raw !== 'string') return { ok: false, error: errorCode }

  if (isCalendarDate(raw)) return { ok: true, value: { kind: 'day', value: raw } }

  if (ISO_INSTANT_PATTERN.test(raw) && isCalendarDate(raw.slice(0, 10))) {
    const timestamp = Date.parse(raw)
    if (Number.isFinite(timestamp)) {
      return { ok: true, value: { kind: 'instant', value: new Date(timestamp).toISOString() } }
    }
  }

  return { ok: false, error: errorCode }
}

/**
 * Parses the optional listing filters. Legacy `YYYY-MM-DD` values are
 * interpreted as UTC days to match the storage format (`Date#toISOString()`):
 * `from` starts at 00:00:00.000 and `to` ends at 23:59:59.999, so both bounds
 * are inclusive. Full ISO-8601 instants are exact bounds and are not expanded,
 * which lets the UI express local-time day boundaries unambiguously.
 */
function parseFilters(request: FastifyRequest): ParseResult<AuditListFilters> {
  const query = (request.query ?? {}) as Record<string, unknown>

  const kind = parseKind(query.kind)
  if (!kind.ok) return kind

  const actor = parseActor(query.actor)
  if (!actor.ok) return actor

  const from = parseDate(query.from, 'invalid_from')
  if (!from.ok) return from

  const to = parseDate(query.to, 'invalid_to')
  if (!to.ok) return to

  const filters: AuditListFilters = {}
  if (kind.value !== undefined) filters.kind = kind.value
  if (actor.value !== undefined) filters.actor = actor.value
  if (from.value !== undefined) {
    filters.from =
      from.value.kind === 'day' ? `${from.value.value}T00:00:00.000Z` : from.value.value
  }
  if (to.value !== undefined) {
    filters.to = to.value.kind === 'day' ? `${to.value.value}T23:59:59.999Z` : to.value.value
  }
  return { ok: true, value: filters }
}

/**
 * Registers the read-only audit listing under /api/admin. The global
 * preHandler already enforces the admin guard; this handler parses pagination
 * and optional filters and returns sanitized events (the AuditLog strips
 * secrets at write time, so nothing sensitive can reach the response).
 */
export function registerAdminAuditRoutes(app: FastifyInstance, deps: AdminAuditRouteDeps): void {
  app.get('/api/admin/audit', async (request, reply) => {
    const parsed = parseFilters(request)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })

    const limit = parseLimit(request)
    const offset = parseOffset(request)
    return deps.audit.listPage(limit, offset, parsed.value)
  })

  /**
   * Walks and recomputes the audit hash chain. Always answers 200 with a
   * report (`ok: false` names the first bad row): the verdict is data the
   * admin UI displays, not an endpoint error.
   */
  app.get(
    '/api/admin/audit/verify',
    withGate(deps.verifyGate, 5, async () => deps.audit.verify()),
  )
}
