/**
 * 代码高亮（highlight.js，按需加载）
 *
 * 只注册文档里实际用到的语言，避免把 highlight.js 全量打进包。
 * 由 MarkdownViewer 在第一次渲染代码块时动态 import，走独立异步 chunk。
 */
import hljsModule from 'highlight.js/lib/core'
import php from 'highlight.js/lib/languages/php'
import bash from 'highlight.js/lib/languages/bash'
import sql from 'highlight.js/lib/languages/sql'
import ini from 'highlight.js/lib/languages/ini'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import yaml from 'highlight.js/lib/languages/yaml'
import nginx from 'highlight.js/lib/languages/nginx'
import lua from 'highlight.js/lib/languages/lua'
import json from 'highlight.js/lib/languages/json'
import java from 'highlight.js/lib/languages/java'
import http from 'highlight.js/lib/languages/http'
import apache from 'highlight.js/lib/languages/apache'

const hljs = hljsModule && hljsModule.default ? hljsModule.default : hljsModule

const LANGUAGES = {
  php: php,
  bash: bash,
  sql: sql,
  ini: ini,
  dockerfile: dockerfile,
  yaml: yaml,
  nginx: nginx,
  lua: lua,
  json: json,
  java: java,
  http: http,
  apache: apache
}

Object.keys(LANGUAGES).forEach(name => {
  hljs.registerLanguage(name, LANGUAGES[name])
})

// 文档里出现的非标准语言名 -> highlight.js 语言名（空串表示不高亮）
const ALIASES = {
  conf: 'ini',
  text: '',
  plaintext: ''
}

export function normalizeLanguage (raw) {
  const key = String(raw || '').toLowerCase()
  if (!key) {
    return ''
  }
  if (Object.prototype.hasOwnProperty.call(ALIASES, key)) {
    return ALIASES[key]
  }
  return hljs.getLanguage(key) ? key : ''
}

export default hljs
