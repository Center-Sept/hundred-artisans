import { API_KEY_SCOPES, API_KEY_SCOPE_LABELS } from '@hundred-artisans/shared'

/**
 * OpenAPI 3.1 文档（手写，与路由保持一一对应）。
 *
 * 文档本身不含任何密钥；`/api/open/v1/openapi.json` 允许匿名读取，
 * 便于对接方在没有 key 时先拉取契约。服务器以 `/api/open/v1` 为根。
 */
export function openApiDocument(): Record<string, unknown> {
  const errorResponse = (description: string) => ({
    description,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/Error' } },
    },
  })

  return {
    openapi: '3.1.0',
    info: {
      title: '百工 Open API',
      version: '1.0.0',
      description: [
        '百工 对外只读/非敏感写接口。认证使用 `Authorization: Bearer ha.<prefix>.<secret>`。',
        'Key 属于创建它的用户：调用时先按该用户在项目内的既有权限过滤，再由 key 的 scope 收窄。',
        '会话 Cookie 对本 API 无效。错误统一返回 `{ "error": "<code>" }`。',
      ].join('\n\n'),
    },
    servers: [{ url: '/api/open/v1' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'ha.<prefix>.<secret>' },
      },
      parameters: {
        ProjectId: {
          name: 'projectId',
          in: 'path',
          required: true,
          schema: { type: 'integer', minimum: 1 },
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: { type: 'string', description: '稳定错误码' },
            required: {
              type: 'string',
              description: 'insufficient_scope 时给出缺少的 scope',
            },
          },
        },
        WhoAmI: {
          type: 'object',
          properties: {
            user: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                username: { type: 'string' },
                displayName: { type: 'string' },
              },
            },
            key: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                name: { type: 'string' },
                prefix: { type: 'string' },
                scopes: { type: 'array', items: { type: 'string', enum: [...API_KEY_SCOPES] } },
                expiresAt: { type: ['string', 'null'], format: 'date-time' },
              },
            },
          },
        },
        ProjectSummary: {
          type: 'object',
          description: '项目摘要；字段与 GET /projects 响应中的元素一致。',
          additionalProperties: true,
        },
        ProjectDetail: {
          type: 'object',
          description: '项目详情；包含当前用户在该项目中的 myRole 与能力标志。',
          additionalProperties: true,
        },
        ProjectMember: {
          type: 'object',
          description: '项目成员；字段与 GET /projects/{projectId}/members 响应中的元素一致。',
          additionalProperties: true,
        },
        IntegrationView: {
          type: 'object',
          description: '集成的四层状态视图；不含凭据值。',
          additionalProperties: true,
        },
        ReadinessOverview: {
          type: 'object',
          description: '按角色汇总的能力就绪概览。',
          additionalProperties: true,
        },
        AuditEvent: {
          type: 'object',
          description: '已脱敏的审计事件。',
          additionalProperties: true,
        },
        AuditPage: {
          type: 'object',
          properties: {
            events: { type: 'array', items: { $ref: '#/components/schemas/AuditEvent' } },
            total: { type: 'integer' },
            limit: { type: 'integer' },
            offset: { type: 'integer' },
          },
        },
      },
    },
    paths: {
      '/whoami': {
        get: {
          summary: '查看当前 key 与所属用户',
          operationId: 'getWhoAmI',
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/WhoAmI' } },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            429: errorResponse('超过每 key 限流'),
          },
        },
      },
      '/projects': {
        get: {
          summary: '列出当前用户可见的项目',
          description: '需要 scope `project:read`。',
          operationId: 'listProjects',
          'x-required-scopes': ['project:read'],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      projects: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/ProjectSummary' },
                      },
                    },
                  },
                },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            429: errorResponse('超过每 key 限流'),
          },
        },
      },
      '/projects/{projectId}': {
        get: {
          summary: '读取项目详情',
          description: '需要 scope `project:read` 且为项目成员（全局管理员除外）。非成员返回 404。',
          operationId: 'getProject',
          'x-required-scopes': ['project:read'],
          parameters: [{ $ref: '#/components/parameters/ProjectId' }],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { project: { $ref: '#/components/schemas/ProjectDetail' } },
                  },
                },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            404: errorResponse('项目不存在或不可见'),
          },
        },
      },
      '/projects/{projectId}/members': {
        get: {
          summary: '列出项目成员',
          description: '需要 scope `project:read` 且为项目成员。',
          operationId: 'listProjectMembers',
          'x-required-scopes': ['project:read'],
          parameters: [{ $ref: '#/components/parameters/ProjectId' }],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      members: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/ProjectMember' },
                      },
                    },
                  },
                },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            404: errorResponse('项目不存在或不可见'),
          },
        },
      },
      '/projects/{projectId}/integrations': {
        get: {
          summary: '列出项目集成配置状态',
          description: '需要 scope `integration:read`。只返回非敏感配置与探测缓存，不含凭据。',
          operationId: 'listProjectIntegrations',
          'x-required-scopes': ['integration:read'],
          parameters: [{ $ref: '#/components/parameters/ProjectId' }],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      integrations: {
                        type: 'array',
                        items: { $ref: '#/components/schemas/IntegrationView' },
                      },
                    },
                  },
                },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            404: errorResponse('项目不存在或不可见'),
          },
        },
      },
      '/projects/{projectId}/integrations/{systemKey}': {
        put: {
          summary: '更新项目集成配置',
          description:
            '需要 scope `integration:write` 且为项目 owner（全局管理员除外）。PUT 天然幂等；' +
            '只接受集成目录声明的非敏感字段，凭据永远不经过本接口。',
          operationId: 'updateProjectIntegration',
          'x-required-scopes': ['integration:write'],
          parameters: [
            { $ref: '#/components/parameters/ProjectId' },
            {
              name: 'systemKey',
              in: 'path',
              required: true,
              schema: { type: 'string' },
              description: '集成目录 key，例如 gitlab / oag / jenkins / mail。',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['enabled'],
                  properties: {
                    enabled: { type: 'boolean' },
                    config: { type: 'object', additionalProperties: { type: 'string' } },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { integration: { $ref: '#/components/schemas/IntegrationView' } },
                  },
                },
              },
            },
            400: errorResponse('invalid_request / invalid_config / config_incomplete'),
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope 或权限不足'),
            404: errorResponse('项目或集成不存在'),
          },
        },
      },
      '/projects/{projectId}/readiness': {
        get: {
          summary: '读取能力就绪概览',
          description: '需要 scope `readiness:read` 且为项目成员。只读，不触发容器检查。',
          operationId: 'getProjectReadiness',
          'x-required-scopes': ['readiness:read'],
          parameters: [{ $ref: '#/components/parameters/ProjectId' }],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      readiness: { $ref: '#/components/schemas/ReadinessOverview' },
                    },
                  },
                },
              },
            },
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            404: errorResponse('项目不存在或不可见'),
          },
        },
      },
      '/audit': {
        get: {
          summary: '读取审计事件',
          description:
            '需要 scope `audit:read`。`scope=self`（默认）只看本人；`scope=project` 需要 ' +
            '`projectId` 且为该项目成员，只返回该项目成员产生的事件；`scope=org` 按负责人子树。',
          operationId: 'listAuditEvents',
          'x-required-scopes': ['audit:read'],
          parameters: [
            { name: 'scope', in: 'query', schema: { type: 'string', enum: ['self', 'project', 'org'] } },
            { name: 'projectId', in: 'query', schema: { type: 'integer' } },
            { name: 'kind', in: 'query', schema: { type: 'string' } },
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
          ],
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/AuditPage' } },
              },
            },
            400: errorResponse('invalid_project_id / invalid_time'),
            401: errorResponse('缺少或无效的 API Key'),
            403: errorResponse('缺少 scope'),
            404: errorResponse('项目不存在或不可见'),
          },
        },
      },
    },
  }
}

/** 供管理台展示 scope 文案时复用；文档只暴露 code。 */
export const OPEN_API_SCOPE_DOCS = API_KEY_SCOPES.map((scope) => ({
  scope,
  label: API_KEY_SCOPE_LABELS[scope],
}))
