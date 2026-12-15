import Vue from 'vue'
import Router from 'vue-router'
import Home from '@/components/Home'
import DocsView from '@/components/DocsView'
import NotFound from '@/components/NotFound'
import { getDoc } from '@/utils/docRegistry'

Vue.use(Router)

const SITE_NAME = '技术随笔'

const router = new Router({
  mode: 'history',
  base: '/tech-log/',
  routes: [
    {
      path: '/',
      name: 'Home',
      component: Home
    },
    {
      // 文档路由：doc 就是 src/assets/docs 里的文件名（去掉 .md 后缀）
      // 新增 markdown 文件后会自动生效，无需在这里注册
      path: '/docs/:doc',
      name: 'DocsView',
      component: DocsView
    },
    {
      // 兼容旧链接 /git/xxx（新链接统一走 /docs/xxx）
      path: '/git/:doc',
      component: DocsView
    },
    {
      // 兜底：未匹配的路径给出 404 页面，避免 router-view 整块空白
      path: '*',
      name: 'NotFound',
      component: NotFound
    }
  ],
  // 切换文档时回到页面顶部（浏览器前进/后退时恢复原来的位置）
  scrollBehavior (to, from, savedPosition) {
    if (savedPosition) {
      return savedPosition
    }
    // 带 #锚点（比如搜索结果）：滚到对应小节，留出固定导航栏的高度
    if (to.hash) {
      return { selector: to.hash, offset: { x: 0, y: 84 } }
    }
    return { x: 0, y: 0 }
  }
})

// 文档元信息在主包里是同步可用的，导航完成即可更新标签页标题
router.afterEach((to) => {
  if (typeof document === 'undefined') {
    return
  }
  if (to.name === 'Home') {
    document.title = SITE_NAME
    return
  }
  if (to.name === 'NotFound') {
    document.title = '页面未找到 · ' + SITE_NAME
    return
  }
  const doc = to.params && to.params.doc ? getDoc(to.params.doc) : null
  document.title = (doc ? doc.title : '文档未找到') + ' · ' + SITE_NAME
})

export default router
