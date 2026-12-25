/**
 * 轻量 Prometheus 指标注册表（text exposition format 0.0.4）。
 *
 * 网关只需要 counter / gauge / histogram 三种原语，为此引入 prom-client 不值得；
 * 这里集中控制标签基数、转义与输出格式，业务代码只调用 inc / set / observe。
 * 输出是 `/metrics` 的唯一来源，指标名与标签名都必须是合法的 Prometheus 标识符。
 */

export type MetricLabels = Record<string, string>

interface CounterSample {
  labels: Array<[string, string]>
  value: number
}

interface GaugeSample {
  labels: Array<[string, string]>
  value: number
}

interface HistogramSample {
  labels: Array<[string, string]>
  /** 与 HTTP_DURATION_BUCKETS 一一对应的累计计数。 */
  buckets: number[]
  sum: number
  count: number
}

type Sample = CounterSample | GaugeSample | HistogramSample

interface Family {
  type: 'counter' | 'gauge' | 'histogram'
  help: string
  samples: Map<string, Sample>
}

/**
 * HTTP 时延桶（秒）。固定桶意味着所有 histogram 共用同一组边界，
 * 渲染时无需再为每个样本保存边界。
 */
export const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

function normalizeLabels(labels: MetricLabels | undefined): Array<[string, string]> {
  if (labels === undefined) return []
  return Object.entries(labels)
    .map(([name, value]) => {
      if (!LABEL_NAME.test(name)) throw new Error(`invalid label name: ${name}`)
      return [name, value] as [string, string]
    })
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
}

function labelKey(labels: Array<[string, string]>): string {
  return JSON.stringify(labels)
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function renderLabels(
  labels: Array<[string, string]>,
  extra?: Array<[string, string]>,
): string {
  const all = extra === undefined ? labels : [...labels, ...extra]
  if (all.length === 0) return ''
  return `{${all.map(([name, value]) => `${name}="${escapeLabelValue(value)}"`).join(',')}}`
}

function formatNumber(value: number): string {
  if (Number.isFinite(value)) return String(value)
  if (value === Number.POSITIVE_INFINITY) return '+Inf'
  if (value === Number.NEGATIVE_INFINITY) return '-Inf'
  return 'NaN'
}

export class MetricsRegistry {
  readonly #families = new Map<string, Family>()

  #family(name: string, type: Family['type'], help: string): Family {
    if (!METRIC_NAME.test(name)) throw new Error(`invalid metric name: ${name}`)
    const existing = this.#families.get(name)
    if (existing !== undefined) {
      if (existing.type !== type) {
        throw new Error(`metric ${name} is already registered as ${existing.type}`)
      }
      return existing
    }
    const family: Family = {
      type,
      help: help.replace(/\n/g, ' '),
      samples: new Map(),
    }
    this.#families.set(name, family)
    return family
  }

  inc(name: string, help: string, labels?: MetricLabels, value = 1): void {
    const family = this.#family(name, 'counter', help)
    const normalized = normalizeLabels(labels)
    const key = labelKey(normalized)
    let sample = family.samples.get(key) as CounterSample | undefined
    if (sample === undefined) {
      sample = { labels: normalized, value: 0 }
      family.samples.set(key, sample)
    }
    sample.value += value
  }

  set(name: string, help: string, value: number, labels?: MetricLabels): void {
    const family = this.#family(name, 'gauge', help)
    const normalized = normalizeLabels(labels)
    family.samples.set(labelKey(normalized), { labels: normalized, value })
  }

  observe(name: string, help: string, value: number, labels?: MetricLabels): void {
    const family = this.#family(name, 'histogram', help)
    const normalized = normalizeLabels(labels)
    const key = labelKey(normalized)
    let sample = family.samples.get(key) as HistogramSample | undefined
    if (sample === undefined) {
      sample = {
        labels: normalized,
        buckets: HTTP_DURATION_BUCKETS.map(() => 0),
        sum: 0,
        count: 0,
      }
      family.samples.set(key, sample)
    }
    sample.count += 1
    sample.sum += value
    for (let index = 0; index < HTTP_DURATION_BUCKETS.length; index += 1) {
      if (value <= HTTP_DURATION_BUCKETS[index]!) sample.buckets[index]! += 1
    }
  }

  /** 按指标名、标签集排序输出，保证同一状态多次渲染结果稳定（便于测试与 diff）。 */
  render(): string {
    const lines: string[] = []
    for (const name of [...this.#families.keys()].sort()) {
      const family = this.#families.get(name)!
      lines.push(`# HELP ${name} ${family.help}`)
      lines.push(`# TYPE ${name} ${family.type}`)
      for (const key of [...family.samples.keys()].sort()) {
        const sample = family.samples.get(key)!
        if (family.type === 'histogram') {
          const histogram = sample as HistogramSample
          for (let index = 0; index < histogram.buckets.length; index += 1) {
            lines.push(
              `${name}_bucket${renderLabels(histogram.labels, [
                ['le', formatNumber(HTTP_DURATION_BUCKETS[index]!)],
              ])} ${histogram.buckets[index]!}`,
            )
          }
          lines.push(
            `${name}_bucket${renderLabels(histogram.labels, [['le', '+Inf']])} ${histogram.count}`,
          )
          lines.push(`${name}_sum${renderLabels(histogram.labels)} ${formatNumber(histogram.sum)}`)
          lines.push(`${name}_count${renderLabels(histogram.labels)} ${histogram.count}`)
        } else {
          const point = sample as CounterSample | GaugeSample
          lines.push(`${name}${renderLabels(point.labels)} ${formatNumber(point.value)}`)
        }
      }
    }
    return `${lines.join('\n')}\n`
  }
}
