<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { ElTag } from 'element-plus'
import type { KbArticleSummary } from '@hundred-artisans/shared'
import { formatDateTime, scopeBadge, scopeTagType, statusLabel, statusTagType } from './kb-ui'

withDefaults(
  defineProps<{
    articles: KbArticleSummary[]
    emptyText?: string
    /** 管理视图里每行都标状态；阅读视图只在草稿/归档时显示。 */
    showStatus?: boolean
  }>(),
  { emptyText: '暂无文章', showStatus: false },
)
</script>

<template>
  <p v-if="articles.length === 0" class="kb-list__empty">{{ emptyText }}</p>
  <ul v-else class="kb-list">
    <li v-for="article in articles" :key="article.id" class="kb-list__item">
      <div class="kb-list__head">
        <RouterLink :to="`/kb/${article.id}`" class="kb-list__title">
          {{ article.title }}
        </RouterLink>
        <ElTag size="small" :type="scopeTagType(article.scope)">{{ scopeBadge(article) }}</ElTag>
        <ElTag
          v-if="showStatus || article.status !== 'published'"
          size="small"
          :type="statusTagType(article.status)"
          effect="plain"
        >{{ statusLabel(article.status) }}</ElTag>
      </div>
      <p v-if="article.snippet !== undefined && article.snippet !== ''" class="kb-list__summary">
        {{ article.snippet }}
      </p>
      <p v-else-if="article.summary !== ''" class="kb-list__summary">{{ article.summary }}</p>
      <p class="kb-list__meta">
        <span v-if="article.categoryName !== null">{{ article.categoryName }}</span>
        <span>更新于 {{ formatDateTime(article.updatedAt) }}</span>
        <ElTag
          v-for="tag in article.tags"
          :key="tag"
          size="small"
          type="info"
          class="kb-list__tag"
        >{{ tag }}</ElTag>
      </p>
    </li>
  </ul>
</template>

<style scoped>
.kb-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.kb-list__item {
  padding: 14px 2px;
  border-bottom: 1px solid var(--ha-border);
}

.kb-list__item:last-child {
  border-bottom: none;
}

.kb-list__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.kb-list__title {
  color: var(--ha-text);
  font-size: 15px;
  font-weight: 600;
  text-decoration: none;
}

.kb-list__title:hover {
  color: var(--ha-primary);
}

.kb-list__summary {
  margin: 6px 0 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
  line-height: 1.6;
  word-break: break-word;
}

.kb-list__meta {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin: 8px 0 0;
  color: var(--ha-text-secondary);
  font-size: 12px;
}

.kb-list__empty {
  margin: 0;
  padding: 24px 0;
  color: var(--ha-text-secondary);
  font-size: 13px;
  text-align: center;
}
</style>
