// useConfirmDestructive — 以 Nuxt UI 4 useOverlay 開 ConfirmDestructive，回傳 Promise<boolean>。
// 由 clade vendor/snippets/destructive-confirm/ 散播，請勿在 consumer 改副本。規約：rules/core/destructive-confirm.md
//
//   const confirmDestructive = useConfirmDestructive()
//   if (await confirmDestructive({ title: '刪除檔案？', target: file.name, consequence: '檔案內容與分享連結會一併刪除',
//     reversible: false, confirmLabel: '刪除檔案' })) await remove(file.id)
import { useOverlay } from '#imports'
import ConfirmDestructive, { type ConfirmDestructiveProps } from './ConfirmDestructive.vue'

export type ConfirmDestructiveOptions = Omit<ConfirmDestructiveProps, 'loading'>

export function useConfirmDestructive() {
  const overlay = useOverlay()
  const modal = overlay.create(ConfirmDestructive)
  return async (options: ConfirmDestructiveOptions): Promise<boolean> => {
    const result = await modal.open(options).result
    return result === true
  }
}
