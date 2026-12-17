/**
 * 分类图标（首页卡片与侧边栏共用）
 *
 * 新增分类时在这里加一条即可；未配置的分类显示默认图标。
 */
const CATEGORY_ICONS = {
  Git: '🌿',
  MySQL: '🗄️',
  PHP: '🐘',
  Hyperf: '⚡',
  网络: '📡',
  设计模式: '🏛️',
  算法: '📊',
  Redis: '🚀',
  Docker: '🐳',
  Linux: '🖥️',
  安全: '🛡️',
  架构: '🏗️',
  'Web 框架': '🧩'
}

const DEFAULT_ICON = '📄'

export function categoryIcon (name) {
  return CATEGORY_ICONS[name] || DEFAULT_ICON
}
