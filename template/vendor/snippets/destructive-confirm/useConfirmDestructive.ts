// useConfirmDestructive — Open ConfirmDestructive via Nuxt UI useOverlay and return Promise<boolean>.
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
