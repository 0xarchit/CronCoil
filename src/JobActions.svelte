<script lang="ts">
  import { Copy, Ellipsis, Pause, Play, Trash2 } from '@lucide/svelte';
  import type { Job } from './model';
  import IconButton from './IconButton.svelte';
  let { job, pending, action }: { job: Job; pending: boolean; action: (command: 'pause' | 'resume' | 'duplicate' | 'delete') => void } = $props();
  let menu = $state<HTMLDialogElement>();
  function choose(command: 'pause' | 'resume' | 'duplicate' | 'delete') {
    menu?.close();
    action(command);
  }
</script>

<IconButton label={'More actions for ' + job.name} aria-haspopup="dialog" disabled={pending} onclick={() => menu?.showModal()}>
  <Ellipsis size={16}/>
</IconButton>
<dialog class="job-action-dialog" bind:this={menu} aria-label={'Actions for ' + job.name}>
  <div class="section-heading"><strong>{job.name}</strong><button type="button" onclick={() => menu?.close()}>Close</button></div>
  <div class="job-action-options">
    {#if ['active', 'paused', 'blocked'].includes(job.state)}
      <button type="button" onclick={() => choose(job.enabled ? 'pause' : 'resume')}>
        {#if job.enabled}<Pause size={16}/> Pause{:else}<Play size={16}/> Resume{/if}
      </button>
    {/if}
    <button type="button" onclick={() => choose('duplicate')}><Copy size={16}/> Duplicate</button>
    <button type="button" class="danger" onclick={() => choose('delete')}><Trash2 size={16}/> Delete</button>
  </div>
</dialog>
