<template>
  <div class="not-found">
    <h1>页面未找到</h1>
    <p>没有找到这个页面，可能是链接写错了，或者文档已经移动。</p>
    <p class="not-found-actions">
      <button type="button" class="search-trigger" @click="openSearch">搜索文档</button>
      <router-link to="/">返回首页查看全部文档</router-link>
    </p>
  </div>
</template>

<script>
export default {
  name: 'NotFound',
  methods: {
    // 顶栏搜索框始终存在：窄屏先点开搜索图标，桌面端直接聚焦输入框
    openSearch () {
      const iconButton = document.querySelector('.search-icon-button')
      if (iconButton) {
        iconButton.click()
        return
      }
      const input = document.querySelector('.search-input')
      if (input) {
        input.focus()
      }
    }
  }
}
</script>

<style scoped>
.not-found {
  max-width: 820px;
  margin: 0;
}

.not-found h1 {
  font-size: 28px;
  margin-bottom: 16px;
}

.not-found p {
  margin: 8px 0;
  color: var(--content-text-light);
}

.not-found a {
  color: var(--link-color);
  text-decoration: none;
}

.not-found a:hover {
  text-decoration: underline;
}

.search-trigger {
  margin-right: 12px;
  padding: 4px 12px;
  font-family: inherit;
  font-size: 14px;
  color: var(--link-color);
  background-color: transparent;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: border-color 0.2s, background-color 0.2s;
}

.search-trigger:hover {
  border-color: var(--theme-color);
  background-color: var(--hover-bg);
}

.search-trigger:focus-visible {
  outline: 2px solid var(--theme-color);
  outline-offset: 2px;
}
</style>
