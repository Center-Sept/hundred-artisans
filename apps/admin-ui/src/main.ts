import { createApp } from 'vue'
import ElementPlus from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import 'element-plus/dist/index.css'
import './base.css'
import App from './App.vue'
import { router } from './router'

// The console is Chinese-only: one global locale keeps date pickers, pagination
// and empty-state strings consistent on every page.
createApp(App).use(ElementPlus, { locale: zhCn }).use(router).mount('#app')
