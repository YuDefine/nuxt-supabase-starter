<!-- 規約與 Nuxt UI 預設對照：rules/core/destructive-confirm.md、同目錄 README.md；請勿在 consumer 改副本 -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'

export interface ConfirmDestructiveProps {
  /** 動詞＋對象的問句，必須以「？」結尾：「刪除檔案？」「移除成員？」。NEVER「確定嗎？」 */
  title: `${string}？` | `${string}?`
  /** 點名對象：名稱或筆數（「Project brief.pdf」「3 筆出貨單」） */
  target: string
  /** 會失去什麼（「檔案內容與分享連結會一併刪除」） */
  consequence: string
  /** 能否復原：false 會顯示「此動作無法復原」；true 要用 recoveryHint 說明怎麼復原 */
  reversible: boolean
  /** 主按鈕：與標題同一個動詞＋對象（「刪除檔案」）。NEVER「確定／是／OK／Yes／Confirm」 */
  confirmLabel: string
  /** reversible=true 時的復原說明（「可在 30 天內從回收桶還原」） */
  recoveryHint?: string
  /** 大範圍不可逆（整個專案／客戶／正式資料）：要輸入這個字串才解鎖危險鈕 */
  requireTypedName?: string
  /** 送出中：危險鈕轉圈、禁止關閉 */
  loading?: boolean
  cancelLabel?: string
}

const {
  title,
  target,
  consequence,
  reversible,
  confirmLabel,
  recoveryHint = undefined,
  requireTypedName = undefined,
  loading = false,
  cancelLabel = '取消',
} = defineProps<ConfirmDestructiveProps>()

const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{
  /** 使用者按下危險鈕 */
  confirm: []
  /** useOverlay 相容：true＝確認、false＝取消／Esc／X */
  close: [confirmed: boolean]
  /** useOverlay 相容：關閉動畫結束，OverlayProvider 靠它 unmount */
  'after:leave': []
}>()

const VAGUE_TITLE = /確定嗎|您確定|你確定|是否確定|are you sure/i
const VAGUE_LABEL = /^\s*(確定|確認|是|好|ok|yes|confirm)\s*$/i
if (import.meta.dev) {
  if (VAGUE_TITLE.test(title) || !/[？?]\s*$/.test(title))
    console.warn('[ConfirmDestructive] title 要寫「動詞＋對象？」（例：刪除檔案？），收到：' + title)
  if (VAGUE_LABEL.test(confirmLabel))
    console.warn('[ConfirmDestructive] confirmLabel 要寫動詞＋對象（例：刪除檔案），收到：' + confirmLabel)
}

const cancelButton = ref<{ $el?: HTMLElement } | null>(null)
const typed = ref('')
watch(open, (v) => {
  if (v) typed.value = ''
})
const locked = computed(() => !!requireTypedName && typed.value.trim() !== requireTypedName)
const recovery = computed(() =>
  reversible ? (recoveryHint ?? '之後可以復原。') : '此動作無法復原。',
)

// @nuxt/ui v4 ModalProps['content'] 省略 HTML 屬性（如 role），但 Modal.vue 執行期將 contentProps 直接 v-bind 給 Reka DialogContent
const modalContent: { onOpenAutoFocus: (e: Event) => void } = Object.assign(
  { onOpenAutoFocus: focusCancel },
  { role: 'alertdialog' },
)

function focusCancel(e: Event) {
  e.preventDefault()
  const el = cancelButton.value?.$el
  ;(el instanceof HTMLElement ? el : null)?.focus()
}

function cancel() {
  if (loading) return
  open.value = false
  emit('close', false)
}

function confirm() {
  if (locked.value || loading) return
  emit('confirm')
  emit('close', true)
}

function onUpdateOpen(v: boolean) {
  if (!v) cancel()
  else open.value = true
}
</script>

<template>
  <UModal
    :open="open"
    :title="title"
    :dismissible="!loading"
    :close="{ disabled: loading }"
    :content="modalContent"
    :ui="{ footer: 'justify-end' }"
    @update:open="onUpdateOpen"
    @after:leave="emit('after:leave')"
  >
    <template #description>
      <span class="font-semibold text-highlighted">{{ target }}</span>：{{ consequence }}
      {{ recovery }}
    </template>
    <template v-if="requireTypedName" #body>
      <UFormField :label="'輸入「' + requireTypedName + '」以解鎖' + confirmLabel">
        <UInput v-model="typed" autocomplete="off" class="w-full" :placeholder="requireTypedName" />
      </UFormField>
    </template>
    <template #footer>
      <UButton ref="cancelButton" color="neutral" variant="outline" :label="cancelLabel" :disabled="loading" @click="cancel" />
      <UButton color="error" :label="confirmLabel" :loading="loading" :disabled="locked" @click="confirm" />
    </template>
  </UModal>
</template>
