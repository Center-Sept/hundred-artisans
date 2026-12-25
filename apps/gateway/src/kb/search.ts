import type { Database } from 'better-sqlite3'

/**
 * 知识库全文索引（FTS5 trigram）。
 *
 * 索引与触发器在网关启动时按可用性创建，而不是写进迁移：FTS5/trigram 依赖
 * SQLite 编译期能力，缺失时若在迁移阶段失败会直接让网关起不来。这里任何
 * 失败都只降级为 LIKE 搜索，并输出固定告警，不影响启动。
 *
 * 外部内容表（content='kb_articles'）的列名必须与主表一致，所以 FTS 列用
 * `tags_json` 而不是 `tags`；trigram 分词器支持中文子串匹配，但少于 3 个
 * 字符的查询命中不了，调用方需要对 1–2 字符走 LIKE 回退。
 */

export interface KbSearchIndex {
  /** True 表示 kb_articles_fts 可用；false 时所有搜索走 LIKE。 */
  available: boolean
  /** 降级原因（仅日志/诊断用，不外露给客户端）。 */
  warning: string | null
}

export interface KbSearchOptions {
  /** 测试用：强制走 LIKE 回退，不创建任何索引对象。 */
  disable?: boolean
}

const FTS_TABLE = 'kb_articles_fts'

/** 建表后首次重建一次索引；后续写入由触发器增量同步。 */
function createIndex(db: Database): void {
  db.exec(`
    create virtual table if not exists ${FTS_TABLE} using fts5(
      title, summary, body, tags_json,
      content='kb_articles',
      content_rowid='id',
      tokenize='trigram'
    )
  `)
  db.exec(`
    create trigger if not exists kb_articles_fts_ai after insert on kb_articles begin
      insert into ${FTS_TABLE}(rowid, title, summary, body, tags_json)
      values (new.id, new.title, new.summary, new.body, new.tags_json);
    end
  `)
  db.exec(`
    create trigger if not exists kb_articles_fts_ad after delete on kb_articles begin
      insert into ${FTS_TABLE}(${FTS_TABLE}, rowid, title, summary, body, tags_json)
      values ('delete', old.id, old.title, old.summary, old.body, old.tags_json);
    end
  `)
  db.exec(`
    create trigger if not exists kb_articles_fts_au after update on kb_articles begin
      insert into ${FTS_TABLE}(${FTS_TABLE}, rowid, title, summary, body, tags_json)
      values ('delete', old.id, old.title, old.summary, old.body, old.tags_json);
      insert into ${FTS_TABLE}(rowid, title, summary, body, tags_json)
      values (new.id, new.title, new.summary, new.body, new.tags_json);
    end
  `)
}

/**
 * 确保 FTS 索引可用。可重复调用：表/触发器已存在时只做存在性检查。
 * 新建索引（或库里有旧数据而索引为空）时重建一次，保证历史文章可搜索。
 */
export function setupKbSearch(db: Database, options: KbSearchOptions = {}): KbSearchIndex {
  if (options.disable === true) {
    return { available: false, warning: 'disabled by configuration' }
  }
  try {
    const existed = db
      .prepare("select name from sqlite_master where name = ?")
      .get(FTS_TABLE) as { name: string } | undefined
    createIndex(db)
    if (existed === undefined) {
      // 首次创建：把迁移/导入已有文章灌进索引。
      db.exec(`insert into ${FTS_TABLE}(${FTS_TABLE}) values('rebuild')`)
    }
    return { available: true, warning: null }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 固定前缀便于日志检索；不含任何数据内容。
    console.warn(`[kb] FTS5 trigram unavailable, search falls back to LIKE: ${message}`)
    return { available: false, warning: message }
  }
}

/** 至少 3 个字符才能用 trigram 命中。 */
export const FTS_MIN_QUERY_LENGTH = 3

/** LIKE 模式转义：`%`、`_`、`\` 按字面匹配（配合 `escape '\'`）。 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

/** FTS5 查询串：整段包成带引号短语并转义内部双引号，杜绝语法注入/500。 */
export function escapeFtsQuery(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}
