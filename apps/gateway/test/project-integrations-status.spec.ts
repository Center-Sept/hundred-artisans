import { expect, test, vi } from 'vitest'
import { INTEGRATION_KEYS, type IntegrationKey } from '@hundred-artisans/shared'
import { openDb, migrate } from '../src/db'
import { ProjectStore } from '../src/projects/store'
import type { ProbeService } from '../src/integrations/probe'
import { INTEGRATION_DEFINITIONS } from '../src/integrations/registry'
import { IntegrationStatusService } from '../src/integrations/status'
import type { SecretMeta, SecretsStore } from '../src/secrets/store'

type Db = ReturnType<typeof openDb>

const FIXED_TIME = '2026-01-01T00:00:00.000Z'

function seed(db: Db): number {
  db.prepare(
    "insert into roles(id,parent_id,name,kind) values (1,null,'管理员','admin'),(2,null,'开发','category')",
  ).run()
  const insertUser = db.prepare(
    `insert into users(id,username,display_name,role_id,password_hash,status,created_at,must_change_password)
     values (?, ?, ?, ?, 'x', ?, ?, 0)`,
  )
  insertUser.run(1, 'root-admin', 'Root Admin', 1, 'active', FIXED_TIME)
  insertUser.run(2, 'owner-user', 'Owner User', 2, 'active', FIXED_TIME)
  insertUser.run(3, 'member-user', 'Member User', 2, 'active', FIXED_TIME)
  insertUser.run(4, 'outsider-user', 'Outsider User', 2, 'active', FIXED_TIME)
  insertUser.run(5, 'disabled-user', 'Disabled User', 2, 'disabled', FIXED_TIME)
  insertUser.run(6, 'other-member', 'Other Member', 2, 'active', FIXED_TIME)

  const projectId = Number(
    db
      .prepare(
        `insert into projects(name,description,is_system,created_by,created_at,updated_at)
         values ('团队项目', '', 0, 1, ?, ?)`,
      )
      .run(FIXED_TIME, FIXED_TIME).lastInsertRowid,
  )
  const addMember = db.prepare(
    'insert into project_members(project_id,user_id,role,created_at) values (?, ?, ?, ?)',
  )
  addMember.run(projectId, 2, 'owner', FIXED_TIME)
  addMember.run(projectId, 3, 'member', FIXED_TIME)
  addMember.run(projectId, 5, 'member', FIXED_TIME)
  addMember.run(projectId, 6, 'member', FIXED_TIME)
  return projectId
}

interface FakeSecrets {
  secrets: SecretsStore
  list: ReturnType<typeof vi.fn>
  get: ReturnType<typeof vi.fn>
}

/** Metadata-only fake: `get` throws so any accidental decryption fails the test. */
function fakeSecrets(byUser: Record<number, SecretMeta[]>): FakeSecrets {
  const list = vi.fn((userId: number) => byUser[userId] ?? [])
  const get = vi.fn(() => {
    throw new Error('SecretsStore.get must not be called by integration status')
  })
  return { secrets: { list, get } as unknown as SecretsStore, list, get }
}

function fakeProbe(): {
  probeService: ProbeService
  getCached: ReturnType<typeof vi.fn>
  probe: ReturnType<typeof vi.fn>
} {
  const getCached = vi.fn(() => ({
    state: 'not_checked' as const,
    statusCode: null,
    latencyMs: null,
    checkedAt: null,
  }))
  const probe = vi.fn(async () => ({
    state: 'ok' as const,
    statusCode: 200,
    latencyMs: 1,
    checkedAt: FIXED_TIME,
  }))
  return {
    probeService: { getCached, probe } as unknown as ProbeService,
    getCached,
    probe,
  }
}

function buildService(
  db: Db,
  secrets: SecretsStore,
  probeService: ProbeService,
): IntegrationStatusService {
  return new IntegrationStatusService({
    store: new ProjectStore(db),
    secrets,
    probe: probeService,
    env: {},
  })
}

test('listFor returns the seven fixed systems in shared order without decrypting secrets', () => {
  const db = openDb(':memory:')
  migrate(db)
  const projectId = seed(db)
  const { secrets, list, get } = fakeSecrets({
    2: [{ kind: 'oag-pat', updatedAt: FIXED_TIME }],
  })
  const { probeService, getCached, probe } = fakeProbe()
  const service = buildService(db, secrets, probeService)

  const views = service.listFor(projectId, { userId: 2, canSeeTeam: true })
  expect(views.map((view) => view.key)).toEqual([...INTEGRATION_KEYS])
  expect(getCached).toHaveBeenCalledTimes(INTEGRATION_KEYS.length)
  expect(probe).not.toHaveBeenCalled()
  expect(get).not.toHaveBeenCalled()
  // Viewer credentials, plus one metadata read per active project member.
  expect(new Set(list.mock.calls.map((call) => call[0]))).toEqual(new Set([2, 3, 6]))

  const gitlab = views.find((view) => view.key === 'gitlab')!
  expect(gitlab.credential.state).toBe('missing')
  expect(gitlab.teamCredential).toEqual({ configuredMembers: 0, activeMembers: 3 })
})

test('credential modes any/all/none/tenant_oauth derive from list metadata only', () => {
  const db = openDb(':memory:')
  migrate(db)
  const projectId = seed(db)
  const byUser: Record<number, SecretMeta[]> = {
    2: [{ kind: 'gitlab-pat', updatedAt: FIXED_TIME }],
  }
  const { secrets, get } = fakeSecrets(byUser)
  const { probeService } = fakeProbe()
  const service = buildService(db, secrets, probeService)
  const viewer = { userId: 2, canSeeTeam: false }

  const gitlabAny = service.getFor(projectId, 'gitlab', viewer)!
  expect(gitlabAny.credential.mode).toBe('any')
  expect(gitlabAny.credential.state).toBe('configured')
  const kindsAny = new Map(gitlabAny.credential.kinds.map((kind) => [kind.kind, kind]))
  expect(kindsAny.get('gitlab-pat')).toMatchObject({
    configured: true,
    updatedAt: FIXED_TIME,
  })
  expect(kindsAny.get('gitlab-ssh-key')).toMatchObject({ configured: false, updatedAt: null })

  const oag = service.getFor(projectId, 'oag', viewer)!
  expect(oag.credential).toMatchObject({ mode: 'any', state: 'missing' })

  const jenkins = service.getFor(projectId, 'jenkins', viewer)!
  expect(jenkins.credential).toEqual({ mode: 'none', state: 'not_applicable', kinds: [] })

  const docs = service.getFor(projectId, 'tencent-docs', viewer)!
  expect(docs.credential).toEqual({ mode: 'tenant_oauth', state: 'tenant_oauth', kinds: [] })

  // No shipped system uses mode 'all' yet; patch the registry temporarily to
  // prove one-of-two counts as missing and both-of-two as configured.
  const originalMode = INTEGRATION_DEFINITIONS.gitlab.credential.mode
  try {
    INTEGRATION_DEFINITIONS.gitlab.credential.mode = 'all'
    expect(service.getFor(projectId, 'gitlab', viewer)!.credential.state).toBe('missing')

    byUser[2]!.push({ kind: 'gitlab-ssh-key', updatedAt: FIXED_TIME })
    const configured = service.getFor(projectId, 'gitlab', viewer)!
    expect(configured.credential.mode).toBe('all')
    expect(configured.credential.state).toBe('configured')
  } finally {
    INTEGRATION_DEFINITIONS.gitlab.credential.mode = originalMode
  }

  expect(get).not.toHaveBeenCalled()
})

test('team coverage aggregates active members only and never lists them', () => {
  const db = openDb(':memory:')
  migrate(db)
  const projectId = seed(db)
  const byUser: Record<number, SecretMeta[]> = {
    2: [{ kind: 'gitlab-pat', updatedAt: FIXED_TIME }],
    3: [
      { kind: 'gitlab-pat', updatedAt: FIXED_TIME },
      { kind: 'gitlab-ssh-key', updatedAt: FIXED_TIME },
    ],
    // Disabled members are excluded from activeMembers and configuredMembers.
    5: [
      { kind: 'gitlab-pat', updatedAt: FIXED_TIME },
      { kind: 'gitlab-ssh-key', updatedAt: FIXED_TIME },
    ],
    6: [],
  }
  const { secrets, get } = fakeSecrets(byUser)
  const { probeService } = fakeProbe()
  const service = buildService(db, secrets, probeService)

  const ownerView = service.listFor(projectId, { userId: 2, canSeeTeam: true })
  const gitlab = ownerView.find((view) => view.key === 'gitlab')!
  expect(gitlab.teamCredential).toEqual({ configuredMembers: 2, activeMembers: 3 })
  expect(Object.keys(gitlab.teamCredential!).sort()).toEqual([
    'activeMembers',
    'configuredMembers',
  ])

  // none / tenant_oauth never expose coverage, even to an owner.
  expect(ownerView.find((view) => view.key === 'jenkins')!.teamCredential).toBeNull()
  expect(ownerView.find((view) => view.key === 'tencent-docs')!.teamCredential).toBeNull()

  // Mode 'all' requires every declared kind for a member to count.
  const originalMode = INTEGRATION_DEFINITIONS.gitlab.credential.mode
  try {
    INTEGRATION_DEFINITIONS.gitlab.credential.mode = 'all'
    expect(
      service.getFor(projectId, 'gitlab', { userId: 2, canSeeTeam: true })!.teamCredential,
    ).toEqual({ configuredMembers: 1, activeMembers: 3 })
  } finally {
    INTEGRATION_DEFINITIONS.gitlab.credential.mode = originalMode
  }

  // Plain members get null coverage, not an empty aggregate.
  for (const view of service.listFor(projectId, { userId: 3, canSeeTeam: false })) {
    expect(view.teamCredential, view.key).toBeNull()
  }

  expect(get).not.toHaveBeenCalled()
  expect(JSON.stringify(gitlab.teamCredential)).not.toContain('user')
})

test('update rejects unknown keys and probe delegates to the probe service', async () => {
  const db = openDb(':memory:')
  migrate(db)
  const projectId = seed(db)
  const { secrets } = fakeSecrets({})
  const { probeService, probe } = fakeProbe()
  const service = buildService(db, secrets, probeService)

  expect(
    service.update({
      projectId,
      key: 'not-a-system' as IntegrationKey,
      enabled: false,
      config: {},
      updatedBy: 2,
    }),
  ).toEqual({ ok: false, error: 'invalid_config' })

  const result = await service.probe('oag')
  expect(probe).toHaveBeenCalledWith('oag')
  expect(result).toMatchObject({ state: 'ok', statusCode: 200 })
})
