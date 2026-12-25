import { describe, expect, test } from 'vitest'
import { isAllowed } from '../src/allowlist'

describe('isAllowed 放行网关需要的租户接口', () => {
  const allowed: ReadonlyArray<readonly [string, string]> = [
    ['GET', '/_ping'],
    ['GET', '/version'],
    ['GET', '/containers/json'],
    ['POST', '/containers/create'],
    ['GET', '/containers/hundred-artisans-u-alice/json'],
    ['GET', '/containers/hundred-artisans-u-3f2a9c0d/json'],
    ['GET', '/containers/hundred-artisans-u-alice.bob/json'],
    ['POST', '/containers/hundred-artisans-u-alice/start'],
    ['POST', '/containers/hundred-artisans-u-alice/stop'],
    ['POST', '/containers/hundred-artisans-u-alice/kill'],
    ['GET', '/containers/hundred-artisans-u-alice/logs'],
    ['GET', '/containers/hundred-artisans-u-alice/archive'],
    ['PUT', '/containers/hundred-artisans-u-alice/archive'],
    ['DELETE', '/containers/hundred-artisans-u-alice'],
    ['POST', '/networks/create'],
    ['GET', '/networks/hundred-artisans-u7'],
    ['GET', '/networks/hundred-artisans-u-alice'],
    ['POST', '/networks/hundred-artisans-u7/connect'],
    ['POST', '/networks/hundred-artisans-u7/disconnect'],
    ['DELETE', '/networks/hundred-artisans-u7'],
    ['POST', '/volumes/create'],
    ['GET', '/volumes/hundred-artisans-home-3'],
    ['GET', '/volumes/hundred-artisans-home-0'],
    ['DELETE', '/volumes/hundred-artisans-home-3'],
    ['GET', '/images/hundred-artisans-runtime:0.2.2-rc.5/json'],
    ['GET', '/images/hundred-artisans-runtime:1.0/json'],
  ]

  test.each(allowed)('%s %s 允许', (method, path) => {
    expect(isAllowed(method, path)).toBe(true)
  })

  test('pathname 合约：版本前缀由 parseRequestTarget 一次性剥离，isAllowed 不重复处理', () => {
    expect(isAllowed('GET', '/v1.44/_ping')).toBe(false)
    expect(isAllowed('GET', '/_ping')).toBe(true)
    expect(isAllowed('GET', '/v1.44/containers/hundred-artisans-u-alice/json')).toBe(false)
    expect(isAllowed('GET', '/containers/hundred-artisans-u-alice/json')).toBe(true)
  })

  test('pathname 合约：查询串不属于 pathname，调用方必须自行剥离', () => {
    expect(isAllowed('GET', '/containers/json?all=1')).toBe(false)
    expect(isAllowed('GET', '/containers/json')).toBe(true)
  })
})

describe('isAllowed 拒绝白名单之外的接口', () => {
  const rejected: ReadonlyArray<readonly [string, string]> = [
    ['POST', '/containers/abc/exec'],
    ['POST', '/containers/hundred-artisans-u-alice/exec'],
    ['POST', '/containers/hundred-artisans-u-alice/exec/start'],
    ['GET', '/containers/abc/archive'],
    ['PUT', '/containers/abc/archive'],
    ['GET', '/containers/hundred-artisans-u-alice/archive/extra'],
    ['DELETE', '/containers/hundred-artisans-u-alice/archive'],
    ['GET', '/containers/abc/json'],
    ['GET', '/containers/hundred-artisans-gateway/json'],
    ['DELETE', '/containers/hundred-artisans-docker-proxy'],
    ['DELETE', '/containers/hundred-artisans-gateway'],
    ['GET', '/secrets'],
    ['POST', '/build'],
    ['POST', '/swarm/init'],
    ['GET', '/swarm/secrets'],
    ['POST', '/volumes/prune'],
    ['POST', '/containers/prune'],
    ['POST', '/networks/prune'],
    ['POST', '/images/prune'],
    ['GET', '/volumes/other-volume'],
    ['DELETE', '/volumes/hundred-artisans-home'],
    ['GET', '/networks/bridge'],
    ['DELETE', '/networks/hundred-artisans-gateway'],
    ['GET', '/images/nginx:latest/json'],
    ['GET', '/images/hundred-artisans-runtime/json'],
    ['POST', '/_ping'],
    ['DELETE', '/_ping'],
    ['get', '/_ping'],
    ['GET', '/containers/hundred-artisans-u-alice'],
    ['GET', '/containers/hundred-artisans-u-alice/json/extra'],
    ['POST', '/containers/hundred-artisans-u-alice/restart'],
    ['POST', '/containers/hundred-artisans-u-alice/pause'],
    ['POST', '/networks/hundred-artisans-u7/attach'],
    ['DELETE', '/networks/hundred-artisans-u7/connect'],
    ['GET', '/containers'],
    ['GET', '/info'],
    ['GET', '/events'],
    ['GET', '/exec/abc/start'],
    ['GET', '/'],
    ['GET', '/_ping/extra'],
    ['GET', '/version/'],
  ]

  test.each(rejected)('%s %s 拒绝', (method, path) => {
    expect(isAllowed(method, path)).toBe(false)
  })

  test('拒绝未知路径，无论是否有版本前缀', () => {
    expect(isAllowed('GET', '/v1.44/unknown')).toBe(false)
    expect(isAllowed('GET', '/v2.0/_ping')).toBe(false)
    expect(isAllowed('GET', '/v1.44')).toBe(false)
  })

  test('拒绝路径穿越（含百分号编码与绝对形式 URL）', () => {
    expect(isAllowed('GET', '/containers/../secrets')).toBe(false)
    expect(isAllowed('GET', '/containers/..%2fsecrets/json')).toBe(false)
    expect(isAllowed('GET', '/containers/hundred-artisans-u-../../secrets/json')).toBe(false)
    expect(isAllowed('GET', '//evil.example/_ping')).toBe(false)
    expect(isAllowed('GET', 'http://evil.example/_ping')).toBe(false)
  })
})
