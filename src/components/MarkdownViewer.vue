<template>
  <div class="markdown-wrap">
    <div ref="body" class="markdown-body" v-html="renderedContent" @click="onBodyClick"></div>
    <nav v-if="toc.length" class="doc-toc" aria-label="本页目录">
      <div class="doc-toc-title">本页目录</div>
      <ul class="doc-toc-list">
        <li
          v-for="item in toc"
          :key="item.id"
          class="doc-toc-item"
          :class="['is-level-' + item.level, { 'is-active': item.id === activeTocId }]"
        >
          <a :href="'#' + item.id" @click.prevent="scrollToHeading(item.id)">{{ item.text }}</a>
        </li>
      </ul>
    </nav>
    <div v-if="lightboxSrc" class="img-lightbox" @click="lightboxSrc = ''">
      <img :src="lightboxSrc" alt="">
    </div>
  </div>
</template>

<script>
import { loadMarkdownIt } from '@/utils/markdown'
import { headingId } from '@/utils/anchor'
import { stripFrontMatter } from '@/utils/docMeta'

// highlight.js 和 markdown-it 一样按需加载，首页不下载
let highlightInstance = null
let highlightLoading = null

function loadHighlight () {
  if (highlightInstance) {
    return Promise.resolve(highlightInstance)
  }
  if (!highlightLoading) {
    highlightLoading = import(/* webpackChunkName: "highlight" */ '@/utils/highlight')
      .then(mod => {
        highlightInstance = mod
        highlightLoading = null
        return highlightInstance
      })
      .catch(err => {
        highlightLoading = null
        throw err
      })
  }
  return highlightLoading
}

function addAnchorIds (html) {
  return html.replace(/<h([1-6])>(.*?)<\/h\1>/g, (match, level, text) => {
    return `<h${level} id="${headingId(text)}">${text}</h${level}>`
  })
}

export default {
  name: 'MarkdownViewer',
  props: {
    content: {
      type: String,
      required: true
    }
  },
  data () {
    return {
      // markdown-it 是按需加载的，渲染结果放在这里（不阻塞组件挂载）
      renderedContent: '',
      // 右侧悬浮目录（h2 / h3）
      toc: [],
      activeTocId: '',
      // 图片点击放大
      lightboxSrc: ''
    }
  },
  watch: {
    content: {
      immediate: true,
      handler: 'render'
    }
  },
  mounted () {
    window.addEventListener('scroll', this.handleScroll, { passive: true })
    document.addEventListener('keydown', this.handleKeydown)
  },
  beforeDestroy () {
    window.removeEventListener('scroll', this.handleScroll, { passive: true })
    document.removeEventListener('keydown', this.handleKeydown)
    if (this.copyTimer) {
      clearTimeout(this.copyTimer)
    }
  },
  methods: {
    render () {
      const content = this.content
      if (!content) {
        this.renderedContent = ''
        this.toc = []
        this.activeTocId = ''
        return
      }
      loadMarkdownIt().then(md => {
        // 渲染期间内容可能已经切换成别的文档
        if (this.content === content) {
          // 兜底再剥一次 front matter：正常构建路径已经在 loader 里剥过了
          this.renderedContent = addAnchorIds(md.render(stripFrontMatter(content)))
          this.$nextTick(() => {
            this.enhanceDom()
            this.buildToc()
            // 通知父组件"内容真的进 DOM 了"，便于深链接的 #锚点定位
            this.$emit('rendered')
          })
        }
      }).catch(() => {
        this.renderedContent = ''
      })
    },
    // 渲染后的 DOM 增强：外链、表格横向滚动、代码块、正文目录折叠
    enhanceDom () {
      const body = this.$refs.body
      if (!body) {
        return
      }
      this.enhanceLinks(body)
      this.enhanceTables(body)
      this.enhanceCodeBlocks(body)
      this.enhanceToc(body)
    },
    enhanceLinks (body) {
      const links = body.querySelectorAll('a[href^="http"]')
      links.forEach(link => {
        if (link.hostname && link.hostname !== window.location.hostname) {
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.classList.add('external-link')
        }
      })
    },
    // 表格外包一层可横向滚动的容器，表格本身恢复 table 布局、撑满内容宽度
    enhanceTables (body) {
      body.querySelectorAll('table').forEach(table => {
        if (table.parentElement && table.parentElement.classList.contains('table-wrap')) {
          return
        }
        const wrap = document.createElement('div')
        wrap.className = 'table-wrap'
        table.parentNode.insertBefore(wrap, table)
        wrap.appendChild(table)
      })
    },
    enhanceCodeBlocks (body) {
      const pres = body.querySelectorAll('pre')
      if (!pres.length) {
        return
      }
      pres.forEach(pre => {
        if (pre.parentElement && pre.parentElement.classList.contains('code-block')) {
          return
        }
        const code = pre.querySelector('code')
        const match = code ? /language-([\w-]+)/.exec(code.className) : null
        const rawLang = match ? match[1] : ''

        const wrapper = document.createElement('div')
        wrapper.className = 'code-block'
        const head = document.createElement('div')
        head.className = 'code-head'
        const label = document.createElement('span')
        label.className = 'code-lang'
        label.textContent = rawLang || 'text'
        const copyBtn = document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'code-copy'
        copyBtn.textContent = '复制'
        copyBtn.setAttribute('aria-label', '复制代码')
        head.appendChild(label)
        head.appendChild(copyBtn)
        pre.parentNode.insertBefore(wrapper, pre)
        wrapper.appendChild(head)
        wrapper.appendChild(pre)

        if (!rawLang || rawLang === 'text' || rawLang === 'plaintext') {
          return
        }
        loadHighlight().then(mod => {
          // 高亮是异步的，期间可能已经切到别的文档
          if (!this.$refs.body || !this.$refs.body.contains(code)) {
            return
          }
          const lang = mod.normalizeLanguage(rawLang)
          const engine = mod.default
          if (lang && engine && engine.getLanguage(lang)) {
            try {
              engine.highlightElement(code)
            } catch (e) {
              // 高亮失败不影响正文阅读
            }
          }
        }).catch(() => {})
      })
    },
    // 正文里的「## 目录」列表加折叠按钮；移动端默认收起，避免长目录占满首屏
    enhanceToc (body) {
      const tocHeading = body.querySelector('h2#目录')
      if (!tocHeading) {
        return
      }
      const list = tocHeading.nextElementSibling
      if (!list || list.tagName !== 'UL') {
        return
      }
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'toc-toggle'
      toggle.setAttribute('aria-expanded', 'true')
      toggle.textContent = '收起目录'
      if (window.innerWidth <= 720) {
        list.classList.add('is-collapsed')
        toggle.textContent = '展开目录'
        toggle.setAttribute('aria-expanded', 'false')
      }
      toggle.addEventListener('click', () => {
        const collapsed = list.classList.toggle('is-collapsed')
        toggle.textContent = collapsed ? '展开目录' : '收起目录'
        toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      })
      tocHeading.insertAdjacentElement('afterend', toggle)
    },
    buildToc () {
      const body = this.$refs.body
      if (!body) {
        this.toc = []
        return
      }
      const nodes = body.querySelectorAll('h2, h3')
      const items = []
      nodes.forEach(node => {
        // 跳过正文里的「目录」标题本身
        if (!node.id || node.id === '目录') {
          return
        }
        items.push({
          id: node.id,
          level: node.tagName === 'H2' ? 2 : 3,
          text: node.textContent.trim()
        })
      })
      this.toc = items
      this.updateActiveToc()
    },
    handleScroll () {
      if (this.scrollTicking) {
        return
      }
      this.scrollTicking = true
      window.requestAnimationFrame(() => {
        this.scrollTicking = false
        this.updateActiveToc()
      })
    },
    // scrollspy：找到当前视口顶部之前最后一个标题
    updateActiveToc () {
      if (!this.toc.length) {
        return
      }
      const offset = 100
      const scrollTop = window.pageYOffset
      let current = ''
      for (let i = 0; i < this.toc.length; i++) {
        const el = document.getElementById(this.toc[i].id)
        if (!el) {
          continue
        }
        const top = el.getBoundingClientRect().top + scrollTop
        if (top <= scrollTop + offset) {
          current = this.toc[i].id
        } else {
          break
        }
      }
      if (!current) {
        current = this.toc[0].id
      }
      if (this.activeTocId !== current) {
        this.activeTocId = current
      }
    },
    scrollToHeading (id) {
      const el = document.getElementById(id)
      if (!el) {
        return
      }
      const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const top = el.getBoundingClientRect().top + window.pageYOffset - 84
      window.scrollTo({
        top: top > 0 ? top : 0,
        behavior: reduceMotion ? 'auto' : 'smooth'
      })
      this.activeTocId = id
    },
    handleKeydown (event) {
      if (event.key === 'Escape' && this.lightboxSrc) {
        this.lightboxSrc = ''
      }
    },
    onBodyClick (event) {
      const target = event.target
      if (!target) {
        return
      }
      const copyBtn = target.closest ? target.closest('.code-copy') : null
      if (copyBtn) {
        const block = copyBtn.closest('.code-block')
        const code = block ? block.querySelector('code') : null
        this.copyCode(code ? code.innerText : '', copyBtn)
        return
      }
      if (target.tagName === 'IMG') {
        this.lightboxSrc = target.currentSrc || target.src
      }
    },
    copyCode (text, button) {
      const done = () => {
        button.textContent = '已复制'
        button.classList.add('is-copied')
        if (this.copyTimer) {
          clearTimeout(this.copyTimer)
        }
        this.copyTimer = setTimeout(() => {
          button.textContent = '复制'
          button.classList.remove('is-copied')
        }, 1600)
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => this.fallbackCopy(text, done))
      } else {
        this.fallbackCopy(text, done)
      }
    },
    fallbackCopy (text, done) {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      try {
        document.execCommand('copy')
      } catch (e) {
        // 复制失败不阻断
      }
      document.body.removeChild(textarea)
      done()
    }
  }
}
</script>

<style scoped>
.markdown-wrap {
  display: flex;
  align-items: flex-start;
  gap: 32px;
  width: 100%;
}

.markdown-body {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 820px;
  line-height: 1.7;
  font-size: 16px;
  color: var(--content-text);
}

.markdown-body >>> h1,
.markdown-body >>> h2,
.markdown-body >>> h3,
.markdown-body >>> h4,
.markdown-body >>> h5,
.markdown-body >>> h6 {
  color: var(--heading-text);
  letter-spacing: -0.2px;
  /* 导航栏是固定的，点目录锚点跳转时别把标题压在导航栏下面 */
  scroll-margin-top: 84px;
}

.markdown-body >>> h1 {
  font-size: 30px;
  font-weight: 650;
  margin: 2em 0 1em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--border-color);
}

.markdown-body >>> h2 {
  font-size: 24px;
  font-weight: 650;
  margin: 1.8em 0 0.8em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--border-color);
}

.markdown-body >>> h3 {
  font-size: 19px;
  font-weight: 600;
  margin: 1.5em 0 0.6em;
}

.markdown-body >>> h4 {
  font-size: 16px;
  font-weight: 600;
  margin: 1.2em 0 0.5em;
}

.markdown-body >>> p {
  margin: 1em 0;
  line-height: 1.75;
}

.markdown-body >>> code {
  background-color: var(--code-bg);
  padding: 2px 6px;
  border-radius: 5px;
  font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
  font-size: 0.86em;
  color: var(--code-inline-color);
}

.markdown-body >>> pre {
  background-color: var(--surface-2);
  padding: 16px 18px;
  border-radius: var(--radius-md);
  overflow-x: auto;
  margin: 1.2em 0;
  border: 1px solid var(--border-color);
  tab-size: 2;
}

.markdown-body >>> pre::-webkit-scrollbar {
  height: 8px;
}

.markdown-body >>> pre::-webkit-scrollbar-thumb {
  background-color: var(--border-color);
  border-radius: 4px;
}

.markdown-body >>> pre code {
  background-color: transparent;
  padding: 0;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--content-text);
}

.markdown-body >>> blockquote {
  border-left: 3px solid var(--theme-color);
  margin: 1.2em 0;
  padding: 0.6em 1.1em;
  background-color: var(--surface-2);
  color: var(--content-text-light);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
}

.markdown-body >>> blockquote p {
  margin: 0.3em 0;
}

/* 表格：外包一层横向滚动容器，表格本身撑满内容宽度 */
.markdown-body >>> .table-wrap {
  margin: 1.2em 0;
  overflow-x: auto;
}

.markdown-body >>> table {
  border-collapse: collapse;
  width: 100%;
  font-size: 14px;
}

.markdown-body >>> th,
.markdown-body >>> td {
  border: 1px solid var(--border-color);
  padding: 9px 13px;
  text-align: left;
}

.markdown-body >>> th {
  background-color: var(--surface-2);
  color: var(--heading-text);
  font-weight: 600;
}

.markdown-body >>> tr:nth-child(even) {
  background-color: var(--surface-3);
}

.markdown-body >>> a {
  color: var(--link-color);
  text-decoration: none;
  text-underline-offset: 3px;
}

.markdown-body >>> a:hover {
  text-decoration: underline;
}

.markdown-body >>> a.external-link::after {
  content: '↗';
  display: inline-block;
  margin-left: 2px;
  font-size: 0.78em;
  line-height: 1;
  opacity: 0.65;
}

.markdown-body >>> img {
  max-width: 100%;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  cursor: zoom-in;
}

.markdown-body >>> ul,
.markdown-body >>> ol {
  padding-left: 2em;
  margin: 1em 0;
}

.markdown-body >>> li {
  margin: 0.35em 0;
  line-height: 1.75;
}

.markdown-body >>> hr {
  border: none;
  border-top: 1px solid var(--border-color);
  margin: 2.2em 0;
}

/* ---------- 正文目录折叠 ---------- */
.markdown-body >>> .toc-toggle {
  display: inline-flex;
  align-items: center;
  margin: 0 0 0.8em 0;
  padding: 3px 10px;
  font-family: inherit;
  font-size: 12.5px;
  color: var(--link-color);
  background-color: transparent;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: border-color 0.2s, background-color 0.2s;
}

.markdown-body >>> .toc-toggle:hover {
  border-color: var(--theme-color);
  background-color: var(--hover-bg);
}

.markdown-body >>> .toc-toggle + ul.is-collapsed {
  display: none;
}

/* ---------- 代码块：语言标签 + 复制按钮 + 语法高亮 ---------- */
.markdown-body >>> .code-block {
  margin: 1.2em 0;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background-color: var(--surface-2);
  overflow: hidden;
}

.markdown-body >>> .code-block pre {
  margin: 0;
  border: none;
  border-radius: 0;
  background-color: transparent;
}

.markdown-body >>> .code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px 6px 16px;
  border-bottom: 1px solid var(--border-color);
  font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--content-text-light);
  user-select: none;
}

.markdown-body >>> .code-lang {
  text-transform: lowercase;
  letter-spacing: 0.3px;
}

.markdown-body >>> .code-copy {
  padding: 2px 8px;
  font-family: inherit;
  font-size: 11.5px;
  color: var(--content-text-light);
  background-color: transparent;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}

.markdown-body >>> .code-copy:hover {
  color: var(--link-color);
  border-color: var(--theme-color);
}

.markdown-body >>> .code-copy.is-copied {
  color: var(--link-color);
  border-color: var(--theme-color);
}

.markdown-body >>> .hljs-comment,
.markdown-body >>> .hljs-quote {
  color: var(--code-comment);
  font-style: italic;
}

.markdown-body >>> .hljs-keyword,
.markdown-body >>> .hljs-selector-tag,
.markdown-body >>> .hljs-literal,
.markdown-body >>> .hljs-doctag {
  color: var(--code-keyword);
}

.markdown-body >>> .hljs-string,
.markdown-body >>> .hljs-regexp,
.markdown-body >>> .hljs-addition,
.markdown-body >>> .hljs-meta .hljs-string {
  color: var(--code-string);
}

.markdown-body >>> .hljs-number,
.markdown-body >>> .hljs-symbol,
.markdown-body >>> .hljs-bullet {
  color: var(--code-number);
}

.markdown-body >>> .hljs-title,
.markdown-body >>> .hljs-title.function_,
.markdown-body >>> .hljs-title.class_ {
  color: var(--code-function);
}

.markdown-body >>> .hljs-variable,
.markdown-body >>> .hljs-template-variable,
.markdown-body >>> .hljs-attr,
.markdown-body >>> .hljs-attribute,
.markdown-body >>> .hljs-property,
.markdown-body >>> .hljs-params {
  color: var(--code-variable);
}

.markdown-body >>> .hljs-type,
.markdown-body >>> .hljs-built_in,
.markdown-body >>> .hljs-class .hljs-title {
  color: var(--code-type);
}

.markdown-body >>> .hljs-meta,
.markdown-body >>> .hljs-meta .hljs-keyword {
  color: var(--code-meta);
}

.markdown-body >>> .hljs-tag,
.markdown-body >>> .hljs-name,
.markdown-body >>> .hljs-selector-id,
.markdown-body >>> .hljs-selector-class {
  color: var(--code-tag);
}

.markdown-body >>> .hljs-emphasis {
  font-style: italic;
}

.markdown-body >>> .hljs-strong {
  font-weight: 600;
}

/* ---------- 右侧悬浮目录 ---------- */
.doc-toc {
  flex: none;
  width: 200px;
  position: sticky;
  top: 84px;
  max-height: calc(100vh - 120px);
  overflow-y: auto;
  padding-left: 12px;
  border-left: 1px solid var(--border-color);
  font-size: 12.5px;
  line-height: 1.6;
  scrollbar-width: thin;
  scrollbar-color: var(--border-color) transparent;
}

.doc-toc-title {
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.3px;
  color: var(--heading-text);
}

.doc-toc-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.doc-toc-item a {
  display: block;
  padding: 3px 0 3px 10px;
  margin-left: -13px;
  color: var(--content-text-light);
  text-decoration: none;
  border-left: 2px solid transparent;
  transition: color 0.15s, border-color 0.15s;
}

.doc-toc-item.is-level-3 a {
  padding-left: 22px;
}

.doc-toc-item a:hover {
  color: var(--link-color);
}

.doc-toc-item.is-active a {
  color: var(--link-color);
  border-left-color: var(--theme-color);
  font-weight: 500;
}

/* 宽屏才放得下右侧目录（正文 820 + 间距 32 + 目录 200） */
@media (max-width: 1399px) {
  .doc-toc {
    display: none;
  }
}

/* ---------- 图片放大 ---------- */
.img-lightbox {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background-color: rgba(0, 0, 0, 0.82);
  cursor: zoom-out;
}

.img-lightbox img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 6px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
}

/* ---------- 移动端排版收紧 ---------- */
@media (max-width: 720px) {
  .markdown-body >>> h1 {
    font-size: 24px;
  }

  .markdown-body >>> h2 {
    font-size: 20px;
  }

  .markdown-body >>> h3 {
    font-size: 17px;
  }

  .markdown-body >>> blockquote {
    font-size: 14.5px;
    line-height: 1.7;
    padding: 0.5em 0.9em;
  }
}
</style>
