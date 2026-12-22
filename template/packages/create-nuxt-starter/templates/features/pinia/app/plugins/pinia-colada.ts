import {
  hydrateQueryCache,
  PiniaColada,
  PiniaColadaSSRNoGc,
  serializeQueryCache,
  useQueryCache,
} from '@pinia/colada'

// @pinia/colada-nuxt 在 Nuxt 5 預覽版會被判不相容而停用，先自己接；Nuxt 5 正式版出來後換回模組、刪掉本檔。
export default defineNuxtPlugin({
  name: 'pinia-colada',
  dependsOn: ['pinia'],
  setup(nuxtApp) {
    nuxtApp.vueApp.use(PiniaColada, {
      plugins: import.meta.server ? [PiniaColadaSSRNoGc()] : [],
    })
    const cache = useQueryCache()
    if (import.meta.server) {
      nuxtApp.hook('app:rendered', ({ ssrContext }) => {
        if (ssrContext) ssrContext.payload.pinia_colada = serializeQueryCache(cache)
      })
    } else if (nuxtApp.payload.pinia_colada) {
      hydrateQueryCache(
        cache,
        nuxtApp.payload.pinia_colada as Parameters<typeof hydrateQueryCache>[1],
      )
    }
  },
})
