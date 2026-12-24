<script setup lang="ts">
import NchKbd from '@/components/common/NchKbd.vue'

// A sentence that names a shortcut ("Mit [Ctrl T] startest du einen."), with the key as the same
// chip the buttons show. `keypath` is a message with a `{key}` placeholder.
defineProps<{ keypath: string; keyLabel: string }>()
</script>

<template>
  <i18n-t :keypath tag="span" scope="global">
    <!-- Part of the sentence, so it is read out, stays on touch screens and
         takes the sentence's colour, unlike a bare hint. -->
    <template #key>
      <NchKbd
        :key-label
        is-on-fill
        :aria-hidden="false"
        class="text-current pointer-coarse:inline-grid"
      />
    </template>
  </i18n-t>
</template>
