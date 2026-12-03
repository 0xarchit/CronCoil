<script lang="ts">
  let { label, tone = '', title }: { label: string; tone?: string; title?: string } = $props();
</script>

<span class={'badge ' + tone} {title}>{label}</span>
