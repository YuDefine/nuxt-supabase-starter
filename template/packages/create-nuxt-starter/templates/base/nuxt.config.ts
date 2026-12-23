// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2026-12-15',
  ssr: false,

  modules: [
    // __MODULES__
  ],

  css: ['~/assets/css/main.css'],

  components: [
    {
      path: '~/components',
      pathPrefix: false,
    },
  ],

  // Nuxt 5 預設不再自動 import server 端的 h3／nitro 工具；clade 投影的 server plugin 還靠它
  experimental: {
    nitroAutoImports: true,
  },

  typescript: {
    typeCheck: true,
  },

  runtimeConfig: {
    // __RUNTIME_CONFIG__
    public: {
      // __RUNTIME_CONFIG_PUBLIC__
    },
  },

  // __CONFIG_BLOCKS__

  devtools: {
    enabled: true,
  },

  // __NITRO_CONFIG__
})
